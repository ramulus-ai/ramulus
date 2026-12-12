// Lightweight host memory-pressure probe and RAM-adaptive warm idle ACP session policy.
// Mirrors the macOS XNU `kern.memorystatus_vm_pressure_level` check used in Workbench builds,
// with Linux `/proc/meminfo` and generic `os.freemem()` fallbacks.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { freemem, totalmem } from "node:os";

export type MemoryPressureLevel = "normal" | "warning" | "critical";

export interface MemoryPressureSnapshot {
  level: MemoryPressureLevel;
  totalBytes: number;
  availableBytes: number | null;
  source: "darwin_sysctl" | "linux_meminfo" | "os_freemem";
}

export interface WarmIdleSessionPolicy {
  maxWarmIdleSessions: number;
  idleCloseMs: number;
}

const GIB = 1024 ** 3;

export function parseDarwinSysctlPressureLevel(raw: string | null | undefined): MemoryPressureLevel | null {
  const trimmed = raw?.trim();
  if (trimmed === "1") return "normal";
  if (trimmed === "2") return "warning";
  if (trimmed === "4") return "critical";
  return null;
}

export function parseLinuxMeminfoAvailability(
  raw: string,
): { totalBytes: number; availableBytes: number; level: MemoryPressureLevel } | null {
  const totalMatch = /^MemTotal:\s+(\d+)\s+kB/m.exec(raw);
  const availMatch = /^MemAvailable:\s+(\d+)\s+kB/m.exec(raw);
  if (!totalMatch?.[1] || !availMatch?.[1]) return null;
  const totalBytes = Number(totalMatch[1]) * 1024;
  const availableBytes = Number(availMatch[1]) * 1024;
  if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(availableBytes)) return null;
  const ratio = availableBytes / totalBytes;
  const level: MemoryPressureLevel = ratio < 0.1 ? "critical" : ratio < 0.2 ? "warning" : "normal";
  return { totalBytes, availableBytes, level };
}

function fallbackFreememSnapshot(totalBytes: number, freeBytes: number): MemoryPressureSnapshot {
  const safeTotal = Math.max(1, totalBytes);
  const safeFree = Math.max(0, freeBytes);
  const ratio = safeFree / safeTotal;
  const level: MemoryPressureLevel = ratio < 0.08 ? "critical" : ratio < 0.15 ? "warning" : "normal";
  return { level, totalBytes: safeTotal, availableBytes: safeFree, source: "os_freemem" };
}

function readDarwinSysctlPressure(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], { timeout: 1_000 }, (error, stdout) => {
      resolve(error ? null : stdout);
    });
  });
}

export async function probeMemoryPressure(options?: {
  platform?: NodeJS.Platform;
  totalBytes?: number;
  freeBytes?: number;
  sysctlLevel?: string | null;
  meminfoText?: string | null;
}): Promise<MemoryPressureSnapshot> {
  const plat = options?.platform ?? process.platform;
  const total = options?.totalBytes ?? totalmem();
  const free = options?.freeBytes ?? freemem();

  if (plat === "darwin") {
    const raw = options?.sysctlLevel !== undefined ? options.sysctlLevel : await readDarwinSysctlPressure();
    const parsed = parseDarwinSysctlPressureLevel(raw);
    if (parsed) {
      return { level: parsed, totalBytes: total, availableBytes: null, source: "darwin_sysctl" };
    }
    return fallbackFreememSnapshot(total, free);
  }

  if (plat === "linux") {
    let raw = options?.meminfoText;
    if (raw === undefined) {
      try {
        raw = await readFile("/proc/meminfo", "utf8");
      } catch {
        raw = null;
      }
    }
    const parsed = raw ? parseLinuxMeminfoAvailability(raw) : null;
    if (parsed) {
      return {
        level: parsed.level,
        totalBytes: parsed.totalBytes,
        availableBytes: parsed.availableBytes,
        source: "linux_meminfo",
      };
    }
    return fallbackFreememSnapshot(total, free);
  }

  return fallbackFreememSnapshot(total, free);
}

/**
 * Resolves RAM- and pressure-adapted warm idle ACP session limits:
 * - <= 16 GiB RAM: max 3 idle sessions, 4 min TTL (down from 6 / 10 min)
 * - <= 32 GiB RAM: max 5 idle sessions, 8 min TTL
 * - > 32 GiB RAM:  max 6 idle sessions, 10 min TTL
 * Under OS memory pressure:
 * - warning  -> at most 1 idle session, 2 min TTL
 * - critical -> 0 idle sessions (evict all immediately), 30s TTL
 */
export function resolveWarmIdleSessionPolicy(
  totalMemBytes: number = totalmem(),
  pressure: MemoryPressureLevel = "normal",
): WarmIdleSessionPolicy {
  let base: WarmIdleSessionPolicy;
  if (!Number.isFinite(totalMemBytes) || totalMemBytes <= 16 * GIB) {
    base = { maxWarmIdleSessions: 3, idleCloseMs: 4 * 60_000 };
  } else if (totalMemBytes <= 32 * GIB) {
    base = { maxWarmIdleSessions: 5, idleCloseMs: 8 * 60_000 };
  } else {
    base = { maxWarmIdleSessions: 6, idleCloseMs: 10 * 60_000 };
  }

  if (pressure === "critical") {
    return { maxWarmIdleSessions: 0, idleCloseMs: 30_000 };
  }
  if (pressure === "warning") {
    return {
      maxWarmIdleSessions: Math.min(base.maxWarmIdleSessions, 1),
      idleCloseMs: Math.min(base.idleCloseMs, 2 * 60_000),
    };
  }
  return base;
}
