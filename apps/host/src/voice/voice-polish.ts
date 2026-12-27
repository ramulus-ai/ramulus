import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentAdapter,
  AgentEvent,
  AgentSession,
  ExecutorId,
  ExecutorInfo,
  ModelOption,
  VoicePolishResult,
} from "@ramulus/core";
import type { AuthResolver } from "../application/agents/auth-resolver.ts";
import type { Executors } from "../application/agents/executors.ts";
import { buildVoicePolishPrompt, cleanPolishedOutput } from "./polish-prompt.ts";
import type { LocalVoiceManager } from "./stt-manager.ts";
import { VoiceError } from "./stt-manager.ts";

const DEFAULT_TIMEOUT_MS = 15_000;

export interface VoicePolishServiceOptions {
  voice: Pick<LocalVoiceManager, "getConfig">;
  executors: Pick<Executors, "adapter" | "info">;
  authResolver: Pick<AuthResolver, "resolveForTarget">;
  timeoutMs?: number;
  mkdtemp?: (prefix: string) => string;
  removeScratch?: (path: string) => void;
}

function defaultModel(info: ExecutorInfo): ModelOption | undefined {
  return info.readiness.models.find((model) => model.isDefault) ?? info.readiness.models[0];
}

function lowestEffort(model: ModelOption | undefined): string | null {
  if (!model) return null;
  for (const candidate of ["none", "minimal", "low"]) {
    if (model.efforts.includes(candidate)) return candidate;
  }
  return model.defaultEffort ?? model.efforts[0] ?? null;
}

function abortError(): Error {
  const error = new Error("Voice polish was cancelled");
  error.name = "AbortError";
  return error;
}

function combineSignal(
  request: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const abort = () => controller.abort();
  if (request) {
    if (request.aborted) controller.abort();
    else request.addEventListener("abort", abort, { once: true });
  }
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      request?.removeEventListener("abort", abort);
    },
  };
}

async function nextWithAbort<T>(iterator: AsyncIterator<T>, signal: AbortSignal): Promise<IteratorResult<T>> {
  if (signal.aborted) throw abortError();
  return await new Promise<IteratorResult<T>>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    iterator.next().then(
      (result) => {
        cleanup();
        resolve(result);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal, lateCleanup?: (value: T) => void): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) {
          if (signal.aborted) lateCleanup?.(value);
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

function isUnexpectedRequest(
  event: AgentEvent,
): event is Extract<AgentEvent, { type: "permission.requested" | "question.requested" }> {
  return event.type === "permission.requested" || event.type === "question.requested";
}

export class VoicePolishService {
  readonly #voice: VoicePolishServiceOptions["voice"];
  readonly #executors: VoicePolishServiceOptions["executors"];
  readonly #authResolver: VoicePolishServiceOptions["authResolver"];
  readonly #timeoutMs: number;
  readonly #mkdtemp: (prefix: string) => string;
  readonly #removeScratch: (path: string) => void;

  constructor(options: VoicePolishServiceOptions) {
    this.#voice = options.voice;
    this.#executors = options.executors;
    this.#authResolver = options.authResolver;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#mkdtemp = options.mkdtemp ?? ((prefix) => mkdtempSync(prefix, { encoding: "utf8" }));
    this.#removeScratch = options.removeScratch ?? ((path) => rmSync(path, { recursive: true, force: true }));
  }

  async polish(input: {
    text: string;
    language?: string | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<VoicePolishResult> {
    const rawText = input.text.trim();
    const config = this.#voice.getConfig();
    if (!config.polishEnabled || !config.polishExecutor) {
      throw new VoiceError(400, "polish_not_configured", "AI dictation polish is not configured");
    }
    const executor = config.polishExecutor as ExecutorId;
    const adapter = this.#executors.adapter(executor) as AgentAdapter | null;
    const info = this.#executors.info(executor);
    if (!adapter || !info || info.kind !== "external" || info.readiness.status !== "ready") {
      throw new VoiceError(503, "polish_executor_unavailable", "The selected polish Agent is not ready");
    }
    const selectedModel = info.readiness.models.find((model) => model.id === config.polishModel) ?? defaultModel(info);
    const model = selectedModel?.id ?? config.polishModel ?? null;
    const effort = config.polishEffort ?? lowestEffort(selectedModel);
    const fast = selectedModel?.supportsFast ? true : undefined;
    const prompt = buildVoicePolishPrompt({
      text: rawText,
      language: input.language ?? config.language,
      terms: config.terms,
      instructions: config.polishInstructions,
    });
    const scratch = this.#mkdtemp(join(tmpdir(), "ramulus-voice-polish-"));
    let session: AgentSession | null = null;
    const startedAt = Date.now();
    const combined = combineSignal(input.signal, this.#timeoutMs);
    try {
      chmodSync(scratch, 0o700);
      // The scratch directory must remain empty before the Agent starts. This assertion protects against
      // accidental reuse if a test or future caller supplies a custom temp-directory factory.
      if (readdirSync(scratch).length !== 0)
        throw new VoiceError(503, "polish_scratch_not_empty", "Polish scratch directory is not empty");
      const launch = this.#authResolver.resolveForTarget({ workspaceId: "", executor }, null);
      session = await awaitWithAbort(
        adapter.start({
          cwd: scratch,
          permissionMode: "read-only",
          model,
          effort,
          ...(fast !== undefined ? { fast } : {}),
          env: launch.env,
          ...(launch.extraArgs.length ? { extraArgs: launch.extraArgs } : {}),
          ...(launch.binaryOverride ? { binaryOverride: launch.binaryOverride } : {}),
        }),
        combined.signal,
        (lateSession) => {
          void lateSession.cancel().catch(() => {});
          void lateSession.close().catch(() => {});
        },
      );
      await awaitWithAbort(session.send({ text: `${prompt.system}\n\n${prompt.user}`, mentions: [] }), combined.signal);
      const iterator = session.events()[Symbol.asyncIterator]();
      let output = "";
      let deltaSinceDone = false;
      for (;;) {
        const next = await nextWithAbort(iterator, combined.signal);
        if (next.done) break;
        const event = next.value as AgentEvent;
        if (isUnexpectedRequest(event)) {
          const answer =
            event.type === "permission.requested"
              ? {
                  kind: "permission" as const,
                  optionId:
                    event.options.find((option) => option.kind === "reject_once" || option.kind === "reject_always")
                      ?.id ??
                    event.options[0]?.id ??
                    "reject",
                }
              : { kind: "question" as const, answers: null };
          void session.answer(event.requestId, answer).catch(() => {});
          await session.cancel().catch(() => {});
          throw new VoiceError(503, "polish_request_denied", "The polish Agent requested an unavailable capability");
        }
        const eventType = String((event as { type?: unknown }).type ?? "");
        if (eventType === "text.delta" || eventType === "assistant.delta") {
          output += String(
            (event as { delta?: unknown; text?: unknown }).delta ?? (event as { text?: unknown }).text ?? "",
          );
          deltaSinceDone = true;
        } else if (eventType === "text.done" || eventType === "assistant.done") {
          if (!deltaSinceDone) output += String((event as { text?: unknown }).text ?? "");
          deltaSinceDone = false;
        } else if (eventType === "turn.done") {
          const done = event as { status?: string; message?: string | null };
          if (done.status !== "completed") {
            throw new VoiceError(503, "polish_failed", done.message ?? "The polish Agent did not complete");
          }
          break;
        } else if (eventType === "error") {
          throw new VoiceError(503, "polish_failed", String((event as { message?: unknown }).message ?? "Agent error"));
        }
      }
      const text = cleanPolishedOutput(output);
      return {
        text,
        rawText,
        polished: text !== rawText,
        durationMs: Math.max(0, Date.now() - startedAt),
        executor,
        model,
      };
    } catch (error) {
      if (combined.signal.aborted || input.signal?.aborted) {
        if (input.signal?.aborted) throw error;
        throw new VoiceError(503, "polish_timeout", "Voice polish timed out");
      }
      throw error;
    } finally {
      combined.dispose();
      if (session) {
        await session.cancel().catch(() => {});
        await session.close().catch(() => {});
      }
      this.#removeScratch(scratch);
    }
  }
}
