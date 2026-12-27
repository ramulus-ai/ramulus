import { mkdtempSync, rmSync } from "node:fs";
import { createFakeAdapter, fakeText } from "@ramulus/agents";
import { type ExecutorId, type ExecutorInfo, VoiceConfig } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { VoicePolishService } from "./voice-polish.ts";

const scratchPaths: string[] = [];

afterEach(() => {
  for (const path of scratchPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function makeInfo(overrides: Partial<ExecutorInfo> = {}): ExecutorInfo {
  return {
    id: "fake" as ExecutorId,
    name: "Fake Agent",
    kind: "external",
    protocol: "fake",
    readiness: {
      status: "ready",
      version: "1",
      binary: "/bin/fake",
      message: null,
      loginCommand: null,
      models: [
        {
          id: "fast-model",
          label: "Fast model",
          efforts: ["high", "medium", "low"],
          defaultEffort: "medium",
          supportsFast: true,
          isDefault: true,
        },
      ],
    },
    capabilities: {
      permissionRequests: true,
      permissionModes: ["read-only", "ask", "auto", "full"],
      questions: true,
      plans: true,
      cancel: true,
      steer: false,
      resume: true,
      fork: false,
      modelCatalog: true,
      imageInput: false,
      fileAttachment: false,
    },
    ...overrides,
  };
}

function makeService(
  turns: Parameters<typeof createFakeAdapter>[0]["turns"],
  options: { timeoutMs?: number; config?: Partial<ReturnType<typeof VoiceConfig.parse>> } = {},
) {
  const adapter = createFakeAdapter({ id: "fake", ...(turns ? { turns } : {}) });
  const info = makeInfo();
  const config = VoiceConfig.parse({ polishEnabled: true, polishExecutor: "fake", ...options.config });
  const removed: string[] = [];
  const service = new VoicePolishService({
    voice: { getConfig: () => config },
    executors: {
      adapter: () => adapter,
      info: () => info,
    },
    authResolver: {
      resolveForTarget: () => ({ env: { TEST_AUTH: "1" }, extraArgs: [], binaryOverride: null }),
    },
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    mkdtemp: (prefix) => {
      const path = mkdtempSync(prefix);
      scratchPaths.push(path);
      return path;
    },
    removeScratch: (path) => {
      removed.push(path);
      rmSync(path, { recursive: true, force: true });
    },
  });
  return { adapter, info, service, removed };
}

describe("VoicePolishService", () => {
  it("runs an ephemeral read-only turn with lowest effort and fast tier", async () => {
    const { adapter, service, removed } = makeService([fakeText("answer", "Cleaned text.")]);
    const result = await service.polish({ text: " raw text ", language: "en" });
    expect(result).toMatchObject({ text: "Cleaned text.", rawText: "raw text", polished: true, model: "fast-model" });
    expect(adapter.sessions).toHaveLength(1);
    expect(adapter.sessions[0]?.options.permissionMode).toBe("read-only");
    expect(adapter.sessions[0]?.options.effort).toBe("low");
    expect(adapter.sessions[0]?.options.fast).toBe(true);
    expect(adapter.sessions[0]?.options.library).toBeUndefined();
    expect(adapter.sessions[0]?.options.cwd).toMatch(/ramulus-voice-polish-/);
    expect(adapter.sessions[0]?.closed).toBe(true);
    expect(removed).toHaveLength(1);
  });

  it.each([
    { efforts: ["medium", "low", "minimal", "none"], expected: "none" },
    { efforts: ["medium", "low", "minimal"], expected: "minimal" },
    { efforts: ["medium", "high", "low"], expected: "low" },
  ])(
    "uses $expected on the selected model for null effort despite its medium default",
    async ({ efforts, expected }) => {
      const { adapter, info, service } = makeService([fakeText("answer", "ok")], {
        config: { polishEffort: null, polishModel: "selected" },
      });
      info.readiness.models.push({
        id: "selected",
        label: "Selected model",
        efforts,
        defaultEffort: "medium",
        isDefault: false,
      });
      await service.polish({ text: "raw" });
      expect(adapter.sessions[0]?.options).toMatchObject({ model: "selected", effort: expected });
    },
  );

  it("honors an explicit effort over the lowest tier", async () => {
    const { adapter, service } = makeService([fakeText("answer", "ok")], {
      config: { polishEffort: "high" },
    });
    await service.polish({ text: "raw" });
    expect(adapter.sessions[0]?.options.effort).toBe("high");
  });

  it("hard-denies unexpected permission and question requests", async () => {
    const permission = makeService([[{ kind: "permission", title: "Run a command", onDeny: [] }]]);
    await expect(permission.service.polish({ text: "raw" })).rejects.toMatchObject({ code: "polish_request_denied" });
    expect(permission.adapter.sessions[0]?.answers[0]?.answer).toMatchObject({ kind: "permission" });
    expect(permission.adapter.sessions[0]?.cancelCount).toBeGreaterThan(0);
    expect(permission.adapter.sessions[0]?.closed).toBe(true);

    const question = makeService([
      [
        {
          kind: "question",
          questions: [
            {
              id: "q",
              header: null,
              prompt: "Continue?",
              options: [],
              multiSelect: false,
              allowOther: false,
            },
          ],
        },
      ],
    ]);
    await expect(question.service.polish({ text: "raw" })).rejects.toMatchObject({ code: "polish_request_denied" });
    expect(question.adapter.sessions[0]?.answers[0]?.answer).toEqual({ kind: "question", answers: null });
    expect(question.adapter.sessions[0]?.cancelCount).toBeGreaterThan(0);
  });

  it("aborts a timed out turn and always closes the session and scratch directory", async () => {
    const { adapter, service, removed } = makeService([[{ kind: "hang" }]], { timeoutMs: 10 });
    await expect(service.polish({ text: "raw" })).rejects.toMatchObject({ code: "polish_timeout" });
    expect(adapter.sessions[0]?.cancelCount).toBeGreaterThan(0);
    expect(adapter.sessions[0]?.closed).toBe(true);
    expect(removed).toHaveLength(1);
  });

  it("rejects disabled, non-ready, and non-external executors before starting", async () => {
    const disabled = makeService([fakeText("answer", "unused")], { config: { polishEnabled: false } });
    await expect(disabled.service.polish({ text: "raw" })).rejects.toMatchObject({ code: "polish_not_configured" });
    expect(disabled.adapter.sessions).toHaveLength(0);

    const unavailable = makeService([fakeText("answer", "unused")]);
    unavailable.info.readiness.status = "probing";
    await expect(unavailable.service.polish({ text: "raw" })).rejects.toMatchObject({
      code: "polish_executor_unavailable",
    });
    expect(unavailable.adapter.sessions).toHaveLength(0);
  });
});
