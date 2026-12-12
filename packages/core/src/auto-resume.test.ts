import { describe, expect, it } from "vitest";
import {
  autoResumeCommandId,
  buildAutoResumePrompt,
  DEFAULT_AUTO_RESUME_SETTINGS,
  effectiveAgentAutoResumeMode,
  inferTurnInterruptionKind,
  isAutoResumableInterruption,
  isAutoResumePending,
  resolveAutoResumeSettings,
  sanitizeAutoResumeSettings,
} from "./auto-resume.ts";
import { Command } from "./commands.ts";
import { Turn } from "./items.ts";
import { Agent } from "./model.ts";

describe("auto-resume contracts and rules", () => {
  it("defaults to aggressive mode covering both Host restart and live disconnect", () => {
    const resolved = resolveAutoResumeSettings(null);
    expect(resolved).toEqual(DEFAULT_AUTO_RESUME_SETTINGS);
    expect(resolved.mode).toBe("aggressive");
    expect(resolved.onHostRestart).toBe(true);
    expect(resolved.onLiveDisconnect).toBe(true);
    expect(resolved.graceDelayMs).toBe(4_000);
    expect(resolved.maxAttempts).toBe(2);
  });

  it("sanitizes partial or out-of-range settings safely without throwing", () => {
    const sanitized = sanitizeAutoResumeSettings({
      mode: "safe",
      graceDelayMs: -500,
      maxAttempts: 99,
      freshnessWindowMs: 1_000,
      onLiveDisconnect: false,
      allowExpiredContextCarry: "nope",
    });
    expect(sanitized.mode).toBe("safe");
    expect(sanitized.graceDelayMs).toBe(0);
    expect(sanitized.maxAttempts).toBe(5);
    expect(sanitized.freshnessWindowMs).toBe(60_000);
    expect(sanitized.onLiveDisconnect).toBe(false);
    expect(sanitized.allowExpiredContextCarry).toBe(false);
  });

  it("computes effective per-conversation mode from global setting and Agent override", () => {
    const aggressive = { ...DEFAULT_AUTO_RESUME_SETTINGS, mode: "aggressive" as const };
    const safe = { ...DEFAULT_AUTO_RESUME_SETTINGS, mode: "safe" as const };
    const off = { ...DEFAULT_AUTO_RESUME_SETTINGS, mode: "off" as const };

    expect(effectiveAgentAutoResumeMode(aggressive, undefined)).toBe("aggressive");
    expect(effectiveAgentAutoResumeMode(aggressive, "inherit")).toBe("aggressive");
    expect(effectiveAgentAutoResumeMode(aggressive, "disabled")).toBe("off");
    expect(effectiveAgentAutoResumeMode(safe, "enabled")).toBe("safe");
    expect(effectiveAgentAutoResumeMode(off, "enabled")).toBe("aggressive");
    expect(effectiveAgentAutoResumeMode(off, "inherit")).toBe("off");
  });

  it("never classifies explicit user stop or archive stop as auto-resumable", () => {
    expect(isAutoResumableInterruption("host_restart")).toBe(true);
    expect(isAutoResumableInterruption("host_crash")).toBe(true);
    expect(isAutoResumableInterruption("transport_lost")).toBe(true);
    expect(isAutoResumableInterruption("user_stop")).toBe(false);
    expect(isAutoResumableInterruption("archive")).toBe(false);
    expect(isAutoResumableInterruption("timeout")).toBe(false);
    expect(isAutoResumableInterruption(null)).toBe(false);

    expect(
      inferTurnInterruptionKind({
        status: "interrupted",
        message: "Stopped",
      }),
    ).toBe("user_stop");
    expect(
      inferTurnInterruptionKind({
        status: "interrupted",
        message: "Stopped before archiving",
      }),
    ).toBe("archive");
    expect(
      inferTurnInterruptionKind({
        status: "interrupted",
        message: "Host restarted; turn cancelled cleanly",
      }),
    ).toBe("host_restart");
    expect(
      inferTurnInterruptionKind({
        status: "unknown",
        message: "Host restarted while this turn was in progress; outcome unknown",
      }),
    ).toBe("host_crash");
    expect(
      inferTurnInterruptionKind({
        status: "unknown",
        message: "Connection to Agent was lost; outcome of this turn is unknown",
      }),
    ).toBe("transport_lost");
  });

  it("generates distinct clean vs guarded aggressive prompts and deterministic command IDs", () => {
    expect(autoResumeCommandId("t-root", 1)).toBe("auto-resume:t-root:1");
    expect(autoResumeCommandId("t-root", 2)).toBe("auto-resume:t-root:2");

    const clean = buildAutoResumePrompt({ tier: "clean_interrupted", trigger: "host_restart" });
    expect(clean).toContain("cleanly interrupted");
    expect(clean).not.toContain("Unconfirmed State");

    const aggressive = buildAutoResumePrompt({
      tier: "unknown_aggressive",
      trigger: "transport_lost",
      toolNames: ["npm test", "git status", "npm test"],
    });
    expect(aggressive).toContain("Unconfirmed State");
    expect(aggressive).toContain("npm test, git status");
    expect(aggressive).toContain("read-only checks");
  });

  it("validates extended Agent, Turn, and Command schemas", () => {
    expect(
      Command.parse({
        type: "agent.setAutoResume",
        commandId: "cmd-auto-1",
        agentId: "a-1",
        mode: "disabled",
      }),
    ).toMatchObject({ type: "agent.setAutoResume", mode: "disabled" });
    expect(
      Command.parse({
        type: "autoResume.cancel",
        commandId: "cmd-auto-2",
        agentId: "a-1",
      }),
    ).toMatchObject({ type: "autoResume.cancel", agentId: "a-1" });
    expect(
      Command.parse({
        type: "autoResume.triggerNow",
        commandId: "cmd-auto-3",
      }),
    ).toMatchObject({ type: "autoResume.triggerNow" });

    const turn = Turn.parse({
      id: "t-2",
      agentId: "a-1",
      index: 2,
      status: "unknown",
      startedAt: 1000,
      endedAt: 2000,
      message: "Connection lost",
      interruptionKind: "transport_lost",
      interruptedWithOpenTool: true,
      interruptedToolNames: ["bash"],
      interruptedWaitingForHuman: false,
      origin: "auto_resume",
      autoResumeOfTurnId: "t-1",
      autoResumeAttempt: 1,
    });
    expect(turn.interruptionKind).toBe("transport_lost");
    expect(turn.origin).toBe("auto_resume");

    const state = {
      rootTurnId: "t-1",
      trigger: "host_crash" as const,
      tier: "unknown_aggressive" as const,
      status: "scheduled" as const,
      attempt: 0,
      maxAttempts: 2,
      scheduledAt: 1000,
      runAt: 5000,
      updatedAt: 1000,
      reason: null,
      toolNames: ["bash"],
    };
    expect(isAutoResumePending(state)).toBe(true);
    expect(isAutoResumePending({ ...state, status: "exhausted" })).toBe(false);

    const agent = Agent.parse({
      id: "a-1",
      workspaceId: "w-1",
      title: "Worker",
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      forkOf: null,
      state: "unknown",
      attention: null,
      unread: false,
      archived: false,
      pinned: false,
      nativeRef: { executor: "codex", nativeId: "thr-1" },
      autoResume: "enabled",
      autoResumeState: state,
      createdAt: 1000,
      updatedAt: 2000,
    });
    expect(agent.autoResume).toBe("enabled");
    expect(agent.autoResumeState?.status).toBe("scheduled");
  });
});
