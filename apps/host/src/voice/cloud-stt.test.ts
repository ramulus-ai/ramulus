import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { SecretVault } from "../security/vault.ts";
import { openDb } from "../storage/db.ts";
import { Repo } from "../storage/repo.ts";
import {
  createSilentProbePcm16k,
  createSilentProbeWav16k,
  downsamplePcm16kTo8k,
  maskCloudSttSecret,
  openCloudSttRealtimeSession,
  redactSecretsFromText,
  testCloudSttConnection,
  transcribeWithCloudStt,
} from "./cloud-stt.ts";
import { LocalVoiceManager, wrapPcm16kMonoWav } from "./stt-manager.ts";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop();
    if (fn) await fn();
  }
});

async function startMockVolcengineWsServer(options?: {
  rejectUpgrade?: { status: number; code?: string; message?: string; body?: string };
  failSession?: { code: string; message: string };
  transcript?: string;
  closeEarlyCode?: number;
  closeAckDelayMs?: number;
}) {
  const receivedFrames: Array<Record<string, unknown>> = [];
  const receivedHeaders: Array<IncomingMessage["headers"]> = [];
  const closeEvents: Array<{ code: number; reason: string }> = [];
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    receivedHeaders.push(req.headers);
    if (options?.rejectUpgrade) {
      const { status, code, message, body = "" } = options.rejectUpgrade;
      const lines = [
        `HTTP/1.1 ${status} Error`,
        "Content-Type: application/json",
        ...(code ? [`X-Api-Status-Code: ${code}`] : []),
        ...(message ? [`X-Api-Message: ${message}`] : []),
        `Content-Length: ${Buffer.byteLength(body)}`,
        "",
        body,
      ];
      socket.write(lines.join("\r\n"));
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("close", (code, reason) => {
        closeEvents.push({ code, reason: reason.toString("utf8") });
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        receivedFrames.push(msg);
        if (msg.type === "session.create") {
          if (options?.failSession) {
            ws.send(JSON.stringify({ type: "session.failed", error: options.failSession }));
            return;
          }
          if (options?.closeEarlyCode) {
            ws.close(options.closeEarlyCode, "closed early");
            return;
          }
          ws.send(JSON.stringify({ type: "session.created", session: { id: "sess-test-1" } }));
        } else if (msg.type === "input_audio_buffer.commit") {
          ws.send(
            JSON.stringify({
              type: "conversation.item.input_audio_transcription.partial",
              partial_transcript: "Volc partial",
            }),
          );
          ws.send(JSON.stringify({ type: "input_audio_buffer.committed" }));
          ws.send(
            JSON.stringify({
              type: "conversation.item.input_audio_transcription.completed",
              transcript: options?.transcript ?? "你好，欢迎使用豆包语音识别。",
            }),
          );
        } else if (msg.type === "session.close") {
          const sendClosed = () => ws.send(JSON.stringify({ type: "session.closed" }));
          if (options?.closeAckDelayMs && options.closeAckDelayMs > 0) {
            setTimeout(sendClosed, options.closeAckDelayMs);
          } else {
            sendClosed();
          }
        }
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanupCallbacks.push(async () => {
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as AddressInfo).port;
  return {
    wsUrl: `ws://127.0.0.1:${port}/api/v3/speech-to-text/realtime`,
    receivedFrames,
    receivedHeaders,
    closeEvents,
  };
}

async function startMockRealtimeWsServer(options: {
  provider: "qwen" | "fun" | "openai";
  transcript?: string;
  interim?: { text: string; stash: string };
  interimSentence?: { sentenceId: number; text: string };
  finalSentence?: { sentenceId: number; text: string };
  qwenMode?: "completed" | "silent" | "finished-text";
  finishedDelayMs?: number;
  emptyAudio?: boolean;
  suppressStart?: boolean;
  rejectUpgrade?: { status: number; code?: string; message?: string; body?: string };
  fail?: { code: string; message: string };
}) {
  const receivedFrames: Array<Record<string, unknown>> = [];
  const receivedBinary: Buffer[] = [];
  const receivedHeaders: Array<IncomingMessage["headers"]> = [];
  const receivedUrls: string[] = [];
  const closeEvents: Array<{ code: number; reason: string }> = [];
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    receivedHeaders.push(req.headers);
    receivedUrls.push(req.url ?? "");
    if (options.rejectUpgrade) {
      const { status, code, message, body = "" } = options.rejectUpgrade;
      socket.write(
        [
          `HTTP/1.1 ${status} Error`,
          "Content-Type: application/json",
          ...(code ? [`X-Api-Status-Code: ${code}`] : []),
          ...(message ? [`X-Api-Message: ${message}`] : []),
          `Content-Length: ${Buffer.byteLength(body)}`,
          "",
          body,
        ].join("\r\n"),
      );
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("close", (code, reason) => {
        closeEvents.push({ code, reason: reason.toString("utf8") });
      });
      if (options.provider === "qwen") {
        setTimeout(() => ws.send(JSON.stringify({ type: "session.created", session: { id: "qwen-session" } })), 0);
      }
      ws.on("message", (raw, isBinary) => {
        if (isBinary) {
          receivedBinary.push(Buffer.from(raw as Buffer));
          if (options.provider === "fun" && !options.emptyAudio) {
            const sentence = options.interimSentence
              ? {
                  sentence_id: options.interimSentence.sentenceId,
                  text: options.interimSentence.text,
                  sentence_end: false,
                }
              : { text: "fun partial", sentence_end: false };
            ws.send(
              JSON.stringify({
                header: { name: "result-generated" },
                payload: { output: { sentence } },
              }),
            );
          }
          return;
        }
        const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        receivedFrames.push(msg);
        if (options.fail && (msg.type === "session.create" || msg.type === "session.update" || msg.header)) {
          const event =
            options.provider === "fun"
              ? { header: { name: "task-failed", code: options.fail.code, message: options.fail.message } }
              : { type: "error", error: options.fail };
          ws.send(JSON.stringify(event));
          return;
        }
        if (options.provider === "qwen") {
          if (msg.type === "session.update") {
            ws.send(JSON.stringify({ type: "session.updated", session: { id: "qwen-session" } }));
          } else if (msg.type === "input_audio_buffer.append" && options.interim) {
            ws.send(
              JSON.stringify({
                type: "conversation.item.input_audio_transcription.text",
                ...options.interim,
              }),
            );
          } else if (msg.type === "input_audio_buffer.commit") {
            if ((options.qwenMode ?? "completed") === "completed") {
              ws.send(JSON.stringify({ type: "conversation.item.input_audio_transcription.delta", delta: "Qwen " }));
              ws.send(
                JSON.stringify({
                  type: "conversation.item.input_audio_transcription.text",
                  text: options.transcript ?? "Qwen transcript",
                }),
              );
              ws.send(
                JSON.stringify({
                  type: "conversation.item.input_audio_transcription.completed",
                  transcript: options.transcript ?? "Qwen transcript",
                }),
              );
            }
          } else if (msg.type === "session.finish") {
            const sendFinished = () => {
              const finishedText =
                options.qwenMode === "finished-text" ? { text: options.transcript ?? "Qwen finished text" } : {};
              ws.send(JSON.stringify({ type: "session.finished", ...finishedText }));
            };
            if (options.finishedDelayMs && options.finishedDelayMs > 0)
              setTimeout(sendFinished, options.finishedDelayMs);
            else sendFinished();
          }
          return;
        }
        if (options.provider === "fun") {
          if ((msg.header as Record<string, unknown> | undefined)?.action === "run-task") {
            if (!options.suppressStart) ws.send(JSON.stringify({ header: { name: "task-started" } }));
          } else if ((msg.header as Record<string, unknown> | undefined)?.action === "finish-task") {
            if (options.emptyAudio) {
              ws.send(
                JSON.stringify({
                  header: { name: "task-failed", code: "EmptyAudio", message: "The audio data is empty." },
                }),
              );
              return;
            }
            const sentence = options.finalSentence
              ? {
                  sentence_id: options.finalSentence.sentenceId,
                  text: options.finalSentence.text,
                  sentence_end: true,
                }
              : { text: options.transcript ?? "Fun transcript", sentence_end: true };
            ws.send(
              JSON.stringify({
                header: { name: "result-generated" },
                payload: { output: { sentence } },
              }),
            );
            ws.send(JSON.stringify({ header: { name: "task-finished" } }));
          }
          return;
        }
        if (msg.type === "input_audio_buffer.commit") {
          ws.send(JSON.stringify({ type: "conversation.item.input_audio_transcription.delta", delta: "OpenAI " }));
          ws.send(
            JSON.stringify({
              type: "conversation.item.input_audio_transcription.completed",
              transcript: options.transcript ?? "OpenAI transcript",
            }),
          );
        }
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanupCallbacks.push(async () => {
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as AddressInfo).port;
  return {
    wsUrl: `ws://127.0.0.1:${port}/api-ws/v1`,
    receivedFrames,
    receivedBinary,
    receivedHeaders,
    receivedUrls,
    closeEvents,
  };
}

function createVoiceTestEnv(options: { getEnv?: () => NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-cloud-stt-test-"));
  const db = openDb(join(dir, "host.db"));
  const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
  const vault = new SecretVault(dir, "host-test-1", repo, { ...process.env, RAMULUS_VAULT_KEYCHAIN: "off" });
  const manager = new LocalVoiceManager({
    repo,
    vault,
    modelsDir: join(dir, "models"),
    autoInstallRuntime: false,
    ...(options.getEnv ? { getEnv: options.getEnv } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
  });
  cleanupCallbacks.push(async () => {
    await manager.close();
    vault.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, repo, vault, manager };
}

describe("Cloud STT masking & redaction", () => {
  it("preserves recognizable provider prefixes without exposing secret body", () => {
    expect(maskCloudSttSecret("sk-proj-abcdef1234567890wxyz")).toBe("sk-proj-…wxyz");
    expect(maskCloudSttSecret("sk-ws-abcdef12345678909876")).toBe("sk-ws-…9876");
    expect(maskCloudSttSecret("sk-1234567890abcd")).toBe("sk-…abcd");
    expect(maskCloudSttSecret("pk-1234567890efgh")).toBe("pk-…efgh");
    expect(maskCloudSttSecret("gsk_1234567890ijkl")).toBe("gsk_…ijkl");
    expect(maskCloudSttSecret("12345678-1234-4abc-9def-1234567890ab")).toBe("1234…90ab");
    expect(maskCloudSttSecret("abcd")).toBe("••••");
    expect(maskCloudSttSecret("   ")).toBeNull();
  });

  it("redacts raw secrets echoed back in error strings", () => {
    const secret = "sk-proj-super-secret-value-9999";
    expect(redactSecretsFromText(`Upstream rejected key ${secret} at edge`, [secret])).toBe(
      "Upstream rejected key [REDACTED] at edge",
    );
    expect(redactSecretsFromText("keys 1234 and k9x2p", ["1234", "k9x2p"])).toBe("keys [REDACTED] and [REDACTED]");
    expect(redactSecretsFromText("ab is unable to connect", ["ab"])).toBe("[REDACTED] is unable to connect");
  });
});

describe("Cloud STT protocol adapters (Mock WebSocket providers)", () => {
  it("exposes the unified session lifecycle and buffers chunks before provider readiness", async () => {
    const mock = await startMockRealtimeWsServer({ provider: "qwen", transcript: "buffered qwen text" });
    const session = openCloudSttRealtimeSession({
      preset: "dashscope",
      baseUrl: mock.wsUrl,
      model: "qwen3-asr-flash-realtime",
      apiKey: "sk-ws-session-test-1234",
      language: "zh-CN",
    });
    session.pushPcm16k(createSilentProbePcm16k(200));
    await session.open();
    const result = await session.commit();
    expect(result.text).toBe("buffered qwen text");
    expect(session.getLatestText()).toBe("buffered qwen text");
    expect(mock.receivedFrames.some((frame) => frame.type === "input_audio_buffer.append")).toBe(true);
    session.close();
  });

  it("OpenAI streams 16 kHz PCM as 24 kHz linear-interpolated PCM and uses languages[]", async () => {
    const mock = await startMockRealtimeWsServer({ provider: "openai", transcript: "OpenAI 实时转写" });
    const res = await transcribeWithCloudStt({
      preset: "openai",
      baseUrl: `${mock.wsUrl}?intent=transcription&model=accidental-query-model`,
      model: "gpt-live-transcribe",
      apiKey: "sk-proj-test-openai-key-1234",
      bytes: createSilentProbeWav16k(400),
      mime: "audio/wav",
      language: "zh-CN",
      terms: [{ term: "Ramulus" }],
    });

    expect(res.text).toBe("OpenAI 实时转写");
    expect(res.preset).toBe("openai");
    expect(mock.receivedHeaders[0]?.authorization).toBe("Bearer sk-proj-test-openai-key-1234");
    expect(mock.receivedHeaders[0]?.["openai-beta"]).toBeUndefined();
    expect(mock.receivedUrls[0]).toBe("/api-ws/v1/realtime?intent=transcription");
    const update = mock.receivedFrames.find((frame) => frame.type === "session.update")!;
    expect(update).toMatchObject({
      session: {
        type: "transcription",
        audio: {
          input: {
            format: { type: "audio/pcm", rate: 24_000 },
            transcription: { model: "gpt-live-transcribe", languages: ["zh"] },
            turn_detection: null,
          },
        },
      },
    });
    const append = mock.receivedFrames.find((frame) => frame.type === "input_audio_buffer.append")!;
    const encoded = append.audio as string;
    expect(Buffer.from(encoded, "base64").byteLength).toBe((createSilentProbePcm16k(400).byteLength * 3) / 2);
    const upstream = JSON.stringify(mock.receivedFrames);
    expect(upstream).not.toMatch(/prompt|hotwords|keywords|corpus/i);
  });

  it("DashScope Qwen3 buffers PCM until session.created, updates session, and resolves completed text", async () => {
    const mock = await startMockRealtimeWsServer({ provider: "qwen", transcript: "Qwen3 实时转写" });
    const res = await transcribeWithCloudStt({
      preset: "dashscope",
      baseUrl: mock.wsUrl,
      model: "qwen3-asr-flash-realtime",
      apiKey: "sk-ws-dashscope-test-5678",
      bytes: createSilentProbeWav16k(400),
      mime: "audio/wav",
      language: "zh-CN",
      terms: [{ term: "Ramulus" }],
    });

    expect(res.text).toBe("Qwen3 实时转写");
    expect(mock.receivedHeaders[0]?.authorization).toBe("Bearer sk-ws-dashscope-test-5678");
    expect(mock.receivedHeaders[0]?.["openai-beta"]).toBe("realtime=v1");
    expect(mock.receivedUrls[0]).toBe("/api-ws/v1/realtime?model=qwen3-asr-flash-realtime");
    const update = mock.receivedFrames.find((frame) => frame.type === "session.update")!;
    expect(update).toMatchObject({
      session: {
        input_audio_format: "pcm",
        sample_rate: 16_000,
        turn_detection: null,
        input_audio_transcription: { language: "zh" },
      },
    });
    expect((update.session as Record<string, unknown>).input_audio_transcription).not.toHaveProperty("model");
    expect(mock.receivedFrames.some((frame) => frame.type === "input_audio_buffer.append")).toBe(true);
    expect(mock.receivedFrames.some((frame) => frame.type === "session.finish")).toBe(true);
    expect(mock.receivedFrames.find((frame) => frame.type === "session.update")?.event_id).toEqual(expect.any(String));
    expect(mock.receivedFrames.find((frame) => frame.type === "input_audio_buffer.append")?.event_id).toEqual(
      expect.any(String),
    );
    expect(JSON.stringify(mock.receivedFrames)).not.toMatch(/prompt|hotwords|keywords|corpus/i);
  });

  it("accepts a silent Qwen session.finished as a successful empty probe", async () => {
    const mock = await startMockRealtimeWsServer({ provider: "qwen", qwenMode: "silent" });
    const result = await testCloudSttConnection({
      preset: "dashscope",
      baseUrl: mock.wsUrl,
      model: "qwen3-asr-flash-realtime",
      apiKey: "sk-ws-dashscope-silent-5678",
    });

    expect(result).toMatchObject({ ok: true, model: "qwen3-asr-flash-realtime" });
    expect(mock.receivedFrames.some((frame) => frame.type === "session.finish")).toBe(true);
  });

  it("uses text carried by Qwen session.finished when no completed event arrived", async () => {
    const mock = await startMockRealtimeWsServer({
      provider: "qwen",
      qwenMode: "finished-text",
      transcript: "session.finished 终稿",
    });
    const result = await transcribeWithCloudStt({
      preset: "dashscope",
      baseUrl: mock.wsUrl,
      model: "qwen3-asr-flash-realtime",
      apiKey: "sk-ws-dashscope-finished-text-5678",
      bytes: createSilentProbeWav16k(400),
      mime: "audio/wav",
    });

    expect(result.text).toBe("session.finished 终稿");
  });

  it("waits for session.finished after completed text before resolving and closing Qwen", async () => {
    const mock = await startMockRealtimeWsServer({
      provider: "qwen",
      transcript: "completed then finished",
      finishedDelayMs: 200,
    });
    const session = openCloudSttRealtimeSession({
      preset: "dashscope",
      baseUrl: mock.wsUrl,
      model: "qwen3-asr-flash-realtime",
      apiKey: "sk-ws-dashscope-lifecycle-5678",
    });

    await session.open();
    session.pushPcm16k(createSilentProbePcm16k(200));
    const pending = session.commit();
    await vi.waitFor(() => expect(mock.receivedFrames.some((frame) => frame.type === "session.finish")).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(mock.closeEvents).toHaveLength(0);
    await expect(pending).resolves.toMatchObject({ text: "completed then finished" });
    await vi.waitFor(() => expect(mock.closeEvents.length).toBeGreaterThan(0));
  });

  it("DashScope Qwen3 publishes the unconfirmed stash in its first interim event", async () => {
    const mock = await startMockRealtimeWsServer({
      provider: "qwen",
      interim: { text: "", stash: "首字草稿" },
      transcript: "首字草稿最终稿",
    });
    const session = openCloudSttRealtimeSession({
      preset: "dashscope",
      baseUrl: mock.wsUrl,
      model: "qwen3-asr-flash-realtime",
      apiKey: "sk-ws-dashscope-test-interim-1234",
      language: "zh-CN",
    });

    await session.open();
    session.pushPcm16k(createSilentProbePcm16k(220));
    await vi.waitFor(() => expect(session.getLatestText()).toBe("首字草稿"));
    session.close();
  });

  it("DashScope Fun-ASR sends run-task duplex setup, raw PCM binary, and finish-task", async () => {
    const mock = await startMockRealtimeWsServer({ provider: "fun", transcript: "Fun-ASR 实时转写" });
    const res = await transcribeWithCloudStt({
      preset: "dashscope",
      baseUrl: mock.wsUrl,
      model: "fun-asr-realtime",
      apiKey: "sk-ws-fun-test-5678",
      bytes: createSilentProbeWav16k(400),
      mime: "audio/wav",
      language: "en-US",
      terms: [{ term: "Ramulus" }],
    });

    expect(res.text).toBe("Fun-ASR 实时转写");
    expect(mock.receivedUrls[0]).toBe("/api-ws/v1/inference");
    expect(mock.receivedHeaders[0]?.authorization).toBe("Bearer sk-ws-fun-test-5678");
    const runTask = mock.receivedFrames.find(
      (frame) => (frame.header as Record<string, unknown> | undefined)?.action === "run-task",
    )!;
    expect(runTask).toMatchObject({
      header: { action: "run-task", streaming: "duplex" },
      payload: {
        task_group: "audio",
        task: "asr",
        function: "recognition",
        model: "fun-asr-realtime",
        parameters: { format: "pcm", sample_rate: 16_000, language_hints: ["en"] },
        input: {},
      },
    });
    expect(mock.receivedBinary.length).toBeGreaterThan(0);
    expect(mock.receivedBinary[0]?.byteLength).toBeGreaterThan(0);
    expect(
      mock.receivedFrames.some(
        (frame) => (frame.header as Record<string, unknown> | undefined)?.action === "finish-task",
      ),
    ).toBe(true);
    const finishTask = mock.receivedFrames.find(
      (frame) => (frame.header as Record<string, unknown> | undefined)?.action === "finish-task",
    )!;
    const runHeader = runTask.header as Record<string, unknown>;
    expect(finishTask).toMatchObject({
      header: { action: "finish-task", streaming: "duplex", task_id: runHeader.task_id },
      payload: { input: {} },
    });
    expect(JSON.stringify(mock.receivedFrames)).not.toMatch(/prompt|hotwords|keywords|corpus/i);
  });

  it("accepts run-task EmptyAudio as an authenticated connection probe only after task-started", async () => {
    const secret = "sk-ws-fun-empty-audio-secret-5678";
    const mock = await startMockRealtimeWsServer({ provider: "fun", emptyAudio: true });
    const result = await testCloudSttConnection({
      preset: "dashscope",
      baseUrl: mock.wsUrl,
      model: "fun-asr-realtime",
      apiKey: secret,
    });

    expect(result.ok).toBe(true);
    expect(result.message).toContain("Connected and authenticated");
    expect(result.message).toContain("EmptyAudio");
    expect(result.message).toContain("Composer microphone");
    expect(result.message).toContain("real audio");
    expect(result.message).not.toContain(secret);
  });

  it("keeps run-task EmptyAudio before task-started as a redacted failure", async () => {
    const secret = "sk-ws-fun-empty-audio-before-auth-6789";
    const mock = await startMockRealtimeWsServer({
      provider: "fun",
      fail: { code: "EmptyAudio", message: `probe rejected for ${secret}` },
    });
    const result = await testCloudSttConnection({
      preset: "dashscope",
      baseUrl: mock.wsUrl,
      model: "fun-asr-realtime",
      apiKey: secret,
    });

    expect(result.ok).toBe(false);
    expect(result.code).toBe("cloud_stt_upstream_error");
    expect(result.message).not.toContain(secret);
  });

  it("accepts an HTTP 502 EmptyAudio upgrade response for DashScope run-task probes", async () => {
    const secret = "sk-ws-fun-http-empty-audio-secret-7890";
    const mock = await startMockRealtimeWsServer({
      provider: "fun",
      rejectUpgrade: { status: 502, code: "EmptyAudio", message: `silent probe rejected for ${secret}` },
    });
    const result = await testCloudSttConnection({
      preset: "dashscope",
      baseUrl: mock.wsUrl,
      model: "fun-asr-realtime-2026-02-28",
      apiKey: secret,
    });

    expect(result.ok).toBe(true);
    expect(result.message).toContain("Connected and authenticated");
    expect(result.message).toContain("EmptyAudio");
    expect(result.message).not.toContain(secret);
  });

  it("keeps an unrelated HTTP 502 upgrade response as a redacted failure", async () => {
    const secret = "sk-ws-fun-http-upstream-secret-8901";
    const mock = await startMockRealtimeWsServer({
      provider: "fun",
      rejectUpgrade: { status: 502, code: "UpstreamError", message: `upstream failed for ${secret}` },
    });
    const result = await testCloudSttConnection({
      preset: "dashscope",
      baseUrl: mock.wsUrl,
      model: "fun-asr-realtime-2026-02-28",
      apiKey: secret,
    });

    expect(result.ok).toBe(false);
    expect(result.code).toBe("cloud_stt_upstream_error");
    expect(result.message).not.toContain(secret);
  });

  it("downsamples canonical PCM16 to 8 kHz without mutating the input", () => {
    const input = Buffer.alloc(10);
    [1000, 3000, -2000, -4000, 32767].forEach((sample, index) => {
      input.writeInt16LE(sample, index * 2);
    });
    const output = downsamplePcm16kTo8k(input);
    expect([...Array(output.length / 2)].map((_, index) => output.readInt16LE(index * 2))).toEqual([
      2000, -3000, 32767,
    ]);
    expect(input.readInt16LE(0)).toBe(1000);
    expect(() => downsamplePcm16kTo8k(Buffer.from([0]))).toThrow(/16-bit PCM/);
  });

  it("uses typed 8 kHz run-task metadata and converts binary audio", async () => {
    const mock = await startMockRealtimeWsServer({ provider: "fun", transcript: "8k Fun transcript" });
    const res = await transcribeWithCloudStt({
      preset: "dashscope",
      baseUrl: mock.wsUrl,
      model: "fun-asr-flash-8k-realtime",
      apiKey: "sk-ws-fun-8k-test-5678",
      bytes: createSilentProbeWav16k(400),
      mime: "audio/wav",
    });

    expect(res.text).toBe("8k Fun transcript");
    const runTask = mock.receivedFrames.find(
      (frame) => (frame.header as Record<string, unknown> | undefined)?.action === "run-task",
    )!;
    expect(runTask).toMatchObject({
      payload: { model: "fun-asr-flash-8k-realtime", parameters: { format: "pcm", sample_rate: 8_000 } },
    });
    expect(mock.receivedBinary[0]?.byteLength).toBe(createSilentProbePcm16k(400).byteLength / 2);
  });

  it("enables message-model interim results and replaces a sentence before finalizing", async () => {
    const mock = await startMockRealtimeWsServer({
      provider: "fun",
      interimSentence: { sentenceId: 7, text: "可修订草稿" },
      finalSentence: { sentenceId: 7, text: "最终句子" },
    });
    const session = openCloudSttRealtimeSession({
      preset: "dashscope",
      baseUrl: mock.wsUrl,
      model: "qwen-audio-3.1-asr-flash-message",
      apiKey: "sk-ws-message-test-5678",
    });

    await session.open();
    session.pushPcm16k(createSilentProbePcm16k(200));
    await vi.waitFor(() => expect(session.getLatestText()).toBe("可修订草稿"));
    const result = await session.commit();
    expect(result.text).toBe("最终句子");
    const runTask = mock.receivedFrames.find(
      (frame) => (frame.header as Record<string, unknown> | undefined)?.action === "run-task",
    )!;
    expect(runTask).toMatchObject({
      payload: {
        model: "qwen-audio-3.1-asr-flash-message",
        parameters: { format: "pcm", sample_rate: 16_000, intermediate_result_enabled: true },
      },
    });
  });

  it("cancels a pending run-task and times out without exposing the API key", async () => {
    const mock = await startMockRealtimeWsServer({ provider: "fun", suppressStart: true });
    const controller = new AbortController();
    const session = openCloudSttRealtimeSession({
      preset: "dashscope",
      baseUrl: mock.wsUrl,
      model: "fun-asr-realtime",
      apiKey: "sk-ws-cancel-secret-5678",
      signal: controller.signal,
      timeoutMs: 2_000,
    });
    await session.open();
    session.pushPcm16k(createSilentProbePcm16k(100));
    const pending = session.commit();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    session.close();

    const timeoutResult = await testCloudSttConnection({
      preset: "dashscope",
      baseUrl: mock.wsUrl,
      model: "fun-asr-realtime",
      apiKey: "sk-ws-timeout-secret-9999",
      timeoutMs: 20,
    });
    expect(timeoutResult.ok).toBe(false);
    expect(timeoutResult.code).toBe("cloud_stt_timeout");
    expect(timeoutResult.message).not.toContain("sk-ws-timeout-secret-9999");

    const unsupported = await testCloudSttConnection({
      preset: "dashscope",
      baseUrl: mock.wsUrl,
      model: "unsupported-dashscope-model",
      apiKey: "sk-ws-unsupported-secret-9999",
      timeoutMs: 20,
    });
    expect(unsupported.ok).toBe(false);
    expect(unsupported.code).toBe("cloud_stt_model_unsupported");
    expect(unsupported.message).not.toContain("sk-ws-unsupported-secret-9999");
  });

  it("Volcengine buffers before session.created, updates partial text, and waits for session.closed", async () => {
    const mockWs = await startMockVolcengineWsServer({ transcript: "Volcengine 实时转写" });
    const res = await transcribeWithCloudStt({
      preset: "volcengine",
      baseUrl: mockWs.wsUrl,
      model: "seed-asr-realtime-2.5-261225",
      apiKey: "12345678-1234-4abc-9def-1234567890ab",
      bytes: createSilentProbeWav16k(500),
      mime: "audio/wav",
      language: "zh-CN",
      terms: [{ term: "Ramulus" }],
    });

    expect(res.text).toBe("Volcengine 实时转写");
    expect(mockWs.receivedHeaders[0]?.["x-api-key"]).toBe("12345678-1234-4abc-9def-1234567890ab");
    const createFrame = mockWs.receivedFrames.find((frame) => frame.type === "session.create")!;
    expect(createFrame).toMatchObject({
      session: {
        type: "transcription",
        audio: {
          input: {
            format: { type: "pcm", rate: 16_000 },
            transcription: { model: "seed-asr-realtime-2.5-261225", delay: "low" },
            turn_detection: null,
          },
        },
      },
    });
    expect(JSON.stringify(createFrame)).not.toMatch(/language|prompt|hotwords|keywords|corpus/i);
    expect(
      mockWs.receivedFrames.filter((frame) => frame.type === "input_audio_buffer.append").length,
    ).toBeGreaterThanOrEqual(2);
    expect(mockWs.receivedFrames.some((frame) => frame.type === "input_audio_buffer.commit")).toBe(true);
    expect(mockWs.receivedFrames.some((frame) => frame.type === "session.close")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockWs.closeEvents.length).toBeGreaterThan(0);
  });

  it.each([
    {
      model: "seed-asr-realtime-2.5-261225",
      extension: {
        request: { mode: "transcribe", enable_accelerate_text: true, accelerate_score: 20 },
      },
    },
    { model: "seed-asr-realtime-2.0", extension: undefined },
  ])(
    "Volcengine $model uses the model-specific session.create extension and does not resolve before session.closed",
    async ({ model, extension }) => {
      const mockWs = await startMockVolcengineWsServer({
        transcript: "Volcengine session lifecycle",
        closeAckDelayMs: 300,
      });
      const session = openCloudSttRealtimeSession({
        preset: "volcengine",
        baseUrl: mockWs.wsUrl,
        model,
        apiKey: "vk-volcengine-lifecycle-test-1234",
      });

      await session.open();
      session.pushPcm16k(createSilentProbePcm16k(400));
      const pending = session.commit();
      let settled = false;
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await vi.waitFor(() => expect(mockWs.receivedFrames.some((frame) => frame.type === "session.close")).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(settled).toBe(false);

      await expect(pending).resolves.toMatchObject({
        preset: "volcengine",
        model,
        text: "Volcengine session lifecycle",
      });
      expect(mockWs.receivedFrames.filter((frame) => frame.type === "session.close")).toHaveLength(1);
      await vi.waitFor(() => expect(mockWs.closeEvents.length).toBeGreaterThan(0));
      const createFrame = mockWs.receivedFrames.find((frame) => frame.type === "session.create")!;
      expect(createFrame).toMatchObject({
        session: {
          audio: { input: { transcription: { model, delay: "low" } } },
        },
      });
      if (extension) expect(createFrame).toMatchObject({ extension });
      else expect(createFrame).not.toHaveProperty("extension");
      expect(JSON.stringify(createFrame)).not.toMatch(/prompt|hotwords|keywords|corpus/i);
    },
  );

  it("classifies realtime failures and redacts provider secrets", async () => {
    const secret = "sk-proj-realtime-secret-9999";
    const mock = await startMockRealtimeWsServer({
      provider: "openai",
      fail: { code: "Arrearage", message: `balance rejected ${secret}` },
    });
    const result = await testCloudSttConnection({
      preset: "openai",
      baseUrl: mock.wsUrl,
      model: "gpt-live-transcribe",
      apiKey: secret,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("cloud_stt_quota");
    expect(result.message).not.toContain(secret);
    expect(result.message).toContain("[REDACTED]");
  });

  it("keeps upgrade status classification for all realtime providers", async () => {
    const mock = await startMockRealtimeWsServer({
      provider: "openai",
      rejectUpgrade: { status: 401, code: "invalid_api_key", message: "bad key" },
    });
    const result = await testCloudSttConnection({
      preset: "openai",
      baseUrl: mock.wsUrl,
      model: "gpt-live-transcribe",
      apiKey: "sk-proj-test-key-1234",
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("cloud_stt_auth");
  });

  it("returns invalid URL before opening a realtime socket", async () => {
    const result = await testCloudSttConnection({
      preset: "openai",
      baseUrl: "not-a-valid-url",
      model: "gpt-live-transcribe",
      apiKey: "sk-proj-custom-key-1234",
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("cloud_stt_invalid_url");
  });
});

describe("LocalVoiceManager Cloud STT persistence, routing, terms & fallback", () => {
  it("stores per-preset keys in SecretVault, never in host_kv, and switches cleanly", async () => {
    const { repo, manager } = createVoiceTestEnv();

    manager.updateConfig({
      sttProvider: "cloud_api",
      cloudStt: { preset: "openai" },
      cloudSttApiKey: "sk-proj-openai-secret-1111",
    });
    manager.updateConfig({
      cloudStt: { preset: "volcengine" },
      cloudSttApiKey: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee2222",
    });

    const kvRaw = JSON.stringify(repo.getKv("voice_config"));
    expect(kvRaw).not.toContain("sk-proj-openai-secret-1111");
    expect(kvRaw).not.toContain("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee2222");

    const volcStatus = manager.getStatus().cloudStt!;
    expect(volcStatus.effectivePreset).toBe("volcengine");
    expect(volcStatus.ready).toBe(true);
    expect(volcStatus.apiKeyHint).toBe("aaaa…2222");
    expect(volcStatus.configuredPresets).toEqual(["volcengine", "openai"]);

    // Switching back to OpenAI restores its saved key without re-entering.
    manager.updateConfig({ cloudStt: { preset: "openai" } });
    const sfStatus = manager.getStatus().cloudStt!;
    expect(sfStatus.ready).toBe(true);
    expect(sfStatus.apiKeyHint).toBe("sk-proj-…1111");

    // Clearing active preset key only clears OpenAI, keeping volcengine intact.
    manager.updateConfig({ cloudSttApiKey: null });
    const clearedStatus = manager.getStatus().cloudStt!;
    expect(clearedStatus.configured).toBe(false);
    expect(clearedStatus.apiKeyHint).toBeNull();
    expect(clearedStatus.configuredPresets).toEqual(["volcengine"]);
  });

  it("restores the previous vault key when host_kv persistence fails", () => {
    const { repo, vault, manager } = createVoiceTestEnv();
    manager.updateConfig({
      sttProvider: "cloud_api",
      cloudStt: { preset: "openai" },
      cloudSttApiKey: "sk-proj-old-secret-1111",
    });

    vi.spyOn(repo, "setKv").mockImplementationOnce(() => {
      throw new Error("host_kv write failed");
    });

    expect(() =>
      manager.updateConfig({
        cloudStt: { preset: "openai" },
        cloudSttApiKey: "sk-proj-new-secret-9999",
      }),
    ).toThrow("host_kv write failed");
    expect(vault.readInternalSecret("voice_cloud_stt", "apiKey:openai")).toBe("sk-proj-old-secret-1111");
    expect(repo.getKv("voice_config")).toMatchObject({ cloudStt: { preset: "openai" } });
  });

  it("rejects non-canonical Volcengine WAV input when converters are unavailable", async () => {
    const { manager } = createVoiceTestEnv({
      platform: "linux",
      getEnv: () => ({ ...process.env, PATH: "" }),
    });
    manager.updateConfig({
      sttProvider: "cloud_api",
      cloudStt: { preset: "volcengine", fallbackToLocal: false },
      cloudSttApiKey: "vk-test-secret-9999",
    });

    const pcm = Buffer.alloc(4_410 * 2 * 2);
    const wav = Buffer.alloc(44);
    wav.write("RIFF", 0, "ascii");
    wav.writeUInt32LE(36 + pcm.byteLength, 4);
    wav.write("WAVE", 8, "ascii");
    wav.write("fmt ", 12, "ascii");
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(2, 22);
    wav.writeUInt32LE(44_100, 24);
    wav.writeUInt32LE(176_400, 28);
    wav.writeUInt16LE(4, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36, "ascii");
    wav.writeUInt32LE(pcm.byteLength, 40);

    await expect(
      manager.transcribeAudio({
        bytes: Buffer.concat([wav, pcm]),
        mime: "audio/wav",
        fileName: "stereo-44k.wav",
      }),
    ).rejects.toMatchObject({ code: "unsupported_audio_format" });
  });

  it("transcribes via cloud_api, applies VoiceTerms normalization, and respects fallbackToLocal", async () => {
    const mock = await startMockRealtimeWsServer({ provider: "openai", transcript: "open ramulas workbench" });
    const { manager } = createVoiceTestEnv();
    manager.updateConfig({
      sttProvider: "cloud_api",
      terms: [{ term: "Ramulus", aliases: ["ramulas"] }],
      cloudStt: {
        preset: "openai",
        fallbackToLocal: false,
        presets: {
          openai: { baseUrl: mock.wsUrl, model: "gpt-live-transcribe" },
        },
      },
      cloudSttApiKey: "sk-proj-live-test-key-4321",
    });

    const result = await manager.transcribeAudio({
      bytes: wrapPcm16kMonoWav(Buffer.alloc(3200)),
      mime: "audio/wav",
    });
    expect(result.engine).toBe("cloud_api");
    expect(result.modelId).toBeNull();
    expect(result.cloudProvider).toBe("openai");
    expect(result.cloudModel).toBe("gpt-live-transcribe");
    expect(result.text).toBe("open Ramulus workbench");

    const testResult = await manager.testCloudStt({});
    expect(testResult.ok).toBe(true);
    expect(testResult.preset).toBe("openai");
  });

  it("uses cloud STT in auto mode when no local model is installed", async () => {
    const mock = await startMockRealtimeWsServer({ provider: "openai", transcript: "cloud auto mode" });
    const { manager } = createVoiceTestEnv();
    manager.updateConfig({
      sttProvider: "auto",
      cloudStt: {
        preset: "openai",
        presets: { openai: { baseUrl: mock.wsUrl, model: "gpt-live-transcribe" } },
      },
      cloudSttApiKey: "sk-proj-auto-mode-key-5678",
    });

    const result = await manager.transcribeAudio({
      bytes: createSilentProbeWav16k(400),
      mime: "audio/wav",
    });
    expect(result.engine).toBe("cloud_api");
    expect(result.cloudProvider).toBe("openai");
    expect(result.text).toBe("cloud auto mode");
  });

  it("falls back to local Sherpa-ONNX when cloud_api fails and fallbackToLocal is enabled, or throws when disabled", async () => {
    const failingMock = await startMockRealtimeWsServer({
      provider: "openai",
      fail: { code: "rate_limit", message: "rate limited" },
    });
    const dir = mkdtempSync(join(tmpdir(), "ramulus-cloud-fallback-"));
    const db = openDb(join(dir, "host.db"));
    const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
    const vault = new SecretVault(dir, "host-fallback", repo, { ...process.env, RAMULUS_VAULT_KEYCHAIN: "off" });
    const modelsDir = join(dir, "models");
    const modelDir = join(modelsDir, "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09");
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(modelDir, "model.int8.onnx"), "fake-onnx");
    writeFileSync(join(modelDir, "tokens.txt"), "0 a\n");
    const fakeBinDir = join(dir, "bin");
    mkdirSync(fakeBinDir, { recursive: true });
    const fakeAsrBin = join(fakeBinDir, "sherpa-onnx-offline");
    writeFileSync(fakeAsrBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const manager = new LocalVoiceManager({
      repo,
      vault,
      modelsDir,
      autoInstallRuntime: false,
      getEnv: () => ({ ...process.env, PATH: `${fakeBinDir}:${process.env.PATH ?? ""}` }),
      execFileFn: async () => ({ stdout: JSON.stringify({ text: "local fallback text" }), stderr: "" }),
    });
    cleanupCallbacks.push(async () => {
      await manager.close();
      vault.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    manager.updateConfig({
      sttProvider: "cloud_api",
      activeModelId: "sensevoice-small-int8",
      cloudStt: {
        preset: "openai",
        fallbackToLocal: true,
        presets: { openai: { baseUrl: failingMock.wsUrl, model: "gpt-live-transcribe" } },
      },
      cloudSttApiKey: "sk-proj-fallback-test-key-1234",
    });

    const fallbackRes = await manager.transcribeAudio({
      bytes: createSilentProbeWav16k(400),
      mime: "audio/wav",
    });
    expect(fallbackRes.engine).toBe("sherpa_onnx");
    expect(fallbackRes.modelId).toBe("sensevoice-small-int8");
    expect(fallbackRes.text).toBe("local fallback text");

    // Disable fallbackToLocal -> cloud rate-limit error surfaces directly.
    manager.updateConfig({ cloudStt: { fallbackToLocal: false } });
    await expect(
      manager.transcribeAudio({
        bytes: createSilentProbeWav16k(400),
        mime: "audio/wav",
      }),
    ).rejects.toMatchObject({ code: "cloud_stt_rate_limited" });
  });
});
