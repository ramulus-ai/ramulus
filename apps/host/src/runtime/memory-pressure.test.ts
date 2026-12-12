import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommand } from "../application/commands.ts";
import { createHost } from "../host.ts";
import { createControlledAdapter } from "../testing/controlled-adapter.ts";
import {
  parseDarwinSysctlPressureLevel,
  parseLinuxMeminfoAvailability,
  probeMemoryPressure,
  resolveWarmIdleSessionPolicy,
} from "./memory-pressure.ts";

const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe("Host memory pressure probe & warm idle ACP policy", () => {
  it("parses macOS XNU memorystatus levels and Linux /proc/meminfo accurately", async () => {
    expect(parseDarwinSysctlPressureLevel("1\n")).toBe("normal");
    expect(parseDarwinSysctlPressureLevel("2\n")).toBe("warning");
    expect(parseDarwinSysctlPressureLevel("4\n")).toBe("critical");
    expect(parseDarwinSysctlPressureLevel("99")).toBeNull();

    const macWarn = await probeMemoryPressure({ platform: "darwin", sysctlLevel: "2\n", totalBytes: 16 * 1024 ** 3 });
    expect(macWarn.level).toBe("warning");
    expect(macWarn.source).toBe("darwin_sysctl");

    const linuxCrit = parseLinuxMeminfoAvailability("MemTotal:       16000000 kB\nMemAvailable:    1200000 kB\n");
    expect(linuxCrit?.level).toBe("critical");

    const linuxOk = await probeMemoryPressure({
      platform: "linux",
      meminfoText: "MemTotal:       16000000 kB\nMemAvailable:    8000000 kB\n",
    });
    expect(linuxOk.level).toBe("normal");
    expect(linuxOk.source).toBe("linux_meminfo");
  });

  it("adapts warm idle session caps and TTLs to host RAM and OS memory pressure", () => {
    const GiB = 1024 ** 3;
    expect(resolveWarmIdleSessionPolicy(16 * GiB, "normal")).toEqual({
      maxWarmIdleSessions: 3,
      idleCloseMs: 4 * 60_000,
    });
    expect(resolveWarmIdleSessionPolicy(32 * GiB, "normal")).toEqual({
      maxWarmIdleSessions: 5,
      idleCloseMs: 8 * 60_000,
    });
    expect(resolveWarmIdleSessionPolicy(64 * GiB, "normal")).toEqual({
      maxWarmIdleSessions: 6,
      idleCloseMs: 10 * 60_000,
    });
    expect(resolveWarmIdleSessionPolicy(64 * GiB, "warning")).toEqual({
      maxWarmIdleSessions: 1,
      idleCloseMs: 2 * 60_000,
    });
    expect(resolveWarmIdleSessionPolicy(16 * GiB, "critical")).toEqual({
      maxWarmIdleSessions: 0,
      idleCloseMs: 30_000,
    });
  });

  it("evicts idle warm ACP sessions and skips speculative prewarm under warning and critical pressure", async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-mem-pressure-"));
    tempRoots.push(root);
    const adapter = createControlledAdapter("pressure-test-exec");
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        home: root,
        dataDir: join(root, "data"),
        personalDir: join(root, "personal"),
        hostName: "Pressure Host",
        webDist: null,
      },
      {
        adapters: [adapter],
        probeOnStart: false,
        runtime: { maxWarmIdleSessions: 4, idleCloseMs: 10 * 60_000 },
      },
    );
    try {
      await host.executors.refresh();
      const ws = host.repo.workspaces()[0]!;
      const makeIdleAgent = async (title: string, sessionIdx: number) => {
        const res = await executeCommand(host, {
          type: "agent.create",
          commandId: `create-${title}`,
          workspaceId: ws.id,
          executor: adapter.id,
          model: null,
          effort: null,
          permissionMode: "auto",
          parentId: null,
          text: `ping ${title}`,
          mentions: [],
        });
        if (res.error) throw new Error(res.error.message);
        const agentId = res.result?.agentId;
        if (!agentId) throw new Error("Expected agentId");
        const sess = await adapter.waitForSend(sessionIdx);
        sess.emit({ type: "turn.done", status: "completed", message: null });
        await expect.poll(() => host.repo.agent(agentId)?.state, { timeout: 3_000 }).toBe("idle");
        return agentId;
      };

      const a1 = await makeIdleAgent("one", 1);
      await makeIdleAgent("two", 2);
      await makeIdleAgent("three", 3);
      expect(host.runtime.warmIdleSessionCount()).toBe(3);

      // Warning pressure trims warm idle pool to at most 1 and suppresses speculative prewarm.
      const evictedWarn = host.runtime.applyMemoryPressure("warning");
      expect(evictedWarn).toBe(2);
      expect(host.runtime.warmIdleSessionCount()).toBe(1);
      expect(host.runtime.prewarm(a1)).toEqual({ status: "skipped", reason: "memory_pressure" });

      // Critical pressure evicts the last idle session immediately.
      const evictedCrit = host.runtime.applyMemoryPressure("critical");
      expect(evictedCrit).toBe(1);
      expect(host.runtime.warmIdleSessionCount()).toBe(0);
      await expect.poll(() => adapter.sessions.filter((s) => s.closed).length, { timeout: 2_000 }).toBe(3);
    } finally {
      await host.close();
    }
  });
});
