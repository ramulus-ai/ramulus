// Host-side workspace & local dev-server discovery (macOS/Linux via lsof+ps, Windows via netstat+CIM).
// Runs on the owning Host so both local/remote Workbench clients and Agents see the Host's real listening servers.
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, sep } from "node:path";
import { promisify } from "node:util";
import {
  type BrowserDiscoveredServer,
  detectDevServerFramework,
  evaluateDevServerHttpProbe,
  extractHtmlHeadMeta,
  IGNORED_DEV_SERVER_PROCESSES,
  isRamulusSupervisorCommand,
  type ListeningSocketRow,
  normalizeProcessKey,
  type ProcessMeta,
  parseLsofCwd,
  parseLsofListening,
  parsePsProcessTable,
  parseWindowsNetstatListening,
  parseWindowsProcessJson,
  parseWindowsTasklistCsv,
  resolveDevServerPresentation,
  shouldIgnoreDevServerCandidate,
} from "@ramulus/core";

const execFileAsync = promisify(execFile);
const SERVER_CACHE_MS = 2_500;
const PROBE_TIMEOUT_MS = 450;
const PROBE_MAX_BYTES = 32 * 1024;
const MAX_PROBE_CANDIDATES = 16;
const PROBE_CONCURRENCY = 6;

interface EnrichedCandidate extends ListeningSocketRow {
  ppid: number;
  commandLine: string;
  cwd: string;
  workspaceMatch: boolean;
  framework: string | null;
  isKnownDevServer: boolean;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx] as T);
    }
  });
  await Promise.all(workers);
  return results;
}

function cleanDiscoveredUrl(rawUrl: string, fallbackUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl || fallbackUrl);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
      return null;
    }
    if (parsed.pathname === "/" && !parsed.search && !parsed.hash) {
      return parsed.origin;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export async function probeDiscoveredServerHttp(
  candidate: EnrichedCandidate,
  workspacePath: string | null,
): Promise<BrowserDiscoveredServer | null> {
  const baseUrl = `http://${candidate.host}:${candidate.port}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/`, {
      method: "GET",
      redirect: "follow",
      signal: ac.signal,
      headers: { Accept: "text/html,application/xhtml+xml,application/json;q=0.8,*/*;q=0.5" },
    });
    const finalUrl = cleanDiscoveredUrl(res.url, baseUrl);
    if (!finalUrl) return null;

    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    const detected = detectDevServerFramework(candidate.process, candidate.commandLine, {
      poweredBy: res.headers.get("x-powered-by"),
      server: res.headers.get("server"),
    });
    const framework = detected.framework ?? candidate.framework;
    const isKnownDevServer = candidate.isKnownDevServer || detected.isKnownDevServer;

    const decision = evaluateDevServerHttpProbe({
      status: res.status,
      contentType: ct,
      workspaceMatch: candidate.workspaceMatch,
      isKnownDevServer,
    });
    if (!decision.accept) return null;

    let body = "";
    if (decision.kind === "web" && ct.includes("html") && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let bytes = 0;
      try {
        while (bytes < PROBE_MAX_BYTES) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          body += decoder.decode(chunk.value, { stream: true });
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    } else if (res.body) {
      await res.body.cancel().catch(() => {});
    }

    const meta = body ? extractHtmlHeadMeta(body, finalUrl) : { title: null, favicon: null };
    const presentation = resolveDevServerPresentation({
      htmlTitle: meta.title,
      framework,
      process: candidate.process,
      cwd: candidate.cwd,
      workspacePath,
      workspaceMatch: candidate.workspaceMatch,
      port: candidate.port,
    });

    return {
      url: finalUrl,
      port: candidate.port,
      host: candidate.host,
      process: candidate.process,
      pid: candidate.pid,
      cwd: candidate.cwd,
      title: presentation.title,
      favicon: meta.favicon,
      workspaceMatch: candidate.workspaceMatch,
      framework,
      projectName: presentation.projectName,
      kind: decision.kind,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export class DevServerDiscovery {
  private cache: { key: string; at: number; data: BrowserDiscoveredServer[] } | null = null;
  private readonly flights = new Map<string, Promise<BrowserDiscoveredServer[]>>();
  private readonly excludePorts: () => ReadonlySet<number>;
  private readonly excludePids: () => ReadonlySet<number>;

  constructor(options: { excludePorts?: () => ReadonlySet<number>; excludePids?: () => ReadonlySet<number> } = {}) {
    this.excludePorts = options.excludePorts ?? (() => new Set<number>());
    this.excludePids = options.excludePids ?? (() => new Set<number>([process.pid]));
  }

  async discover(workspacePath: string | null | undefined): Promise<BrowserDiscoveredServer[]> {
    const wsRaw = typeof workspacePath === "string" && isAbsolute(workspacePath) ? workspacePath : null;
    const wsReal = wsRaw ? await realpath(wsRaw).catch(() => wsRaw) : null;
    const cacheKey = wsReal ?? "";
    if (this.cache && this.cache.key === cacheKey && Date.now() - this.cache.at < SERVER_CACHE_MS) {
      return this.cache.data;
    }
    const inflight = this.flights.get(cacheKey);
    if (inflight) return inflight;

    const run = (async (): Promise<BrowserDiscoveredServer[]> => {
      const excludedPorts = this.excludePorts();
      const excludedPids = new Set<number>(this.excludePids());
      excludedPids.add(process.pid);
      let candidates: EnrichedCandidate[] = [];

      if (process.platform === "darwin" || process.platform === "linux") {
        candidates = await this.collectPosixCandidates(wsReal, excludedPorts, excludedPids);
      } else if (process.platform === "win32") {
        candidates = await this.collectWindowsCandidates(wsReal, excludedPorts, excludedPids);
      }

      if (!candidates.length) {
        this.cache = { key: cacheKey, at: Date.now(), data: [] };
        return [];
      }

      const settled = await mapLimit(candidates, PROBE_CONCURRENCY, (c) => probeDiscoveredServerHttp(c, wsReal));
      const found = settled
        .filter((x): x is BrowserDiscoveredServer => x !== null)
        .sort((a, b) => Number(b.workspaceMatch) - Number(a.workspaceMatch) || a.port - b.port);
      this.cache = { key: cacheKey, at: Date.now(), data: found };
      return found;
    })().finally(() => {
      if (this.flights.get(cacheKey) === run) this.flights.delete(cacheKey);
    });
    this.flights.set(cacheKey, run);
    return run;
  }

  private async collectPosixCandidates(
    wsReal: string | null,
    excludedPorts: ReadonlySet<number>,
    excludedPids: Set<number>,
  ): Promise<EnrichedCandidate[]> {
    let listenOut = "";
    try {
      const { stdout } = await execFileAsync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"], {
        timeout: 2000,
        maxBuffer: 2 * 1024 * 1024,
      });
      listenOut = stdout;
    } catch {
      return [];
    }

    const prefiltered = parseLsofListening(listenOut).filter(
      (item) =>
        !excludedPorts.has(item.port) &&
        !excludedPids.has(item.pid) &&
        !IGNORED_DEV_SERVER_PROCESSES.has(normalizeProcessKey(item.process)),
    );
    if (!prefiltered.length) return [];

    const unique = new Map<string, ListeningSocketRow>();
    for (const item of prefiltered) {
      const k = `${item.pid}:${item.port}`;
      const existing = unique.get(k);
      if (!existing || (existing.host === "[::1]" && item.host === "127.0.0.1")) {
        unique.set(k, item);
      }
    }

    const pids = [...new Set([...unique.values()].map((l) => l.pid))];
    const pidArg = pids.join(",");
    const [cwdRes, psRes] = await Promise.allSettled([
      execFileAsync("lsof", ["-a", "-d", "cwd", "-p", pidArg, "-F", "pn"], {
        timeout: 2000,
        maxBuffer: 1024 * 1024,
      }),
      execFileAsync("ps", ["-ww", "-o", "pid=,ppid=,args=", "-p", pidArg], {
        timeout: 2000,
        maxBuffer: 2 * 1024 * 1024,
      }),
    ]);

    const cwdMap = cwdRes.status === "fulfilled" ? parseLsofCwd(cwdRes.value.stdout) : new Map<number, string>();
    const psMap =
      psRes.status === "fulfilled" ? parsePsProcessTable(psRes.value.stdout) : new Map<number, ProcessMeta>();

    if (process.ppid > 1) {
      const parentMeta = psMap.get(process.ppid);
      if (parentMeta && isRamulusSupervisorCommand(parentMeta.commandLine)) {
        excludedPids.add(process.ppid);
      }
    }

    const enriched: EnrichedCandidate[] = [];
    for (const item of unique.values()) {
      const cwd = cwdMap.get(item.pid) ?? "";
      const meta = psMap.get(item.pid);
      const commandLine = meta?.commandLine ?? "";
      const ppid = meta?.ppid ?? 0;
      const workspaceMatch =
        !!wsReal &&
        (cwd === wsReal || cwd.startsWith(`${wsReal}${sep}`) || (!cwd && commandLine.includes(`${wsReal}${sep}`)));

      if (
        shouldIgnoreDevServerCandidate({
          pid: item.pid,
          ppid,
          process: item.process,
          commandLine,
          cwd,
          host: item.host,
          port: item.port,
          workspaceMatch,
          excludedPorts,
          excludedPids,
        })
      ) {
        continue;
      }

      const { framework, isKnownDevServer } = detectDevServerFramework(item.process, commandLine);
      enriched.push({
        ...item,
        ppid,
        commandLine,
        cwd,
        workspaceMatch,
        framework,
        isKnownDevServer,
      });
    }

    return enriched
      .sort(
        (a, b) =>
          Number(b.workspaceMatch) - Number(a.workspaceMatch) ||
          Number(b.isKnownDevServer) - Number(a.isKnownDevServer) ||
          a.port - b.port,
      )
      .slice(0, MAX_PROBE_CANDIDATES);
  }

  private async collectWindowsCandidates(
    wsReal: string | null,
    excludedPorts: ReadonlySet<number>,
    excludedPids: Set<number>,
  ): Promise<EnrichedCandidate[]> {
    const [v4Res, v6Res] = await Promise.allSettled([
      execFileAsync("netstat", ["-ano", "-p", "tcp"], {
        timeout: 2000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      }),
      execFileAsync("netstat", ["-ano", "-p", "tcpv6"], {
        timeout: 1500,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      }),
    ]);
    if (v4Res.status !== "fulfilled") return [];
    let netstatOut = v4Res.value.stdout;
    if (v6Res.status === "fulfilled" && v6Res.value.stdout) {
      netstatOut = `${netstatOut}\n${v6Res.value.stdout}`;
    }

    const rawListeners = parseWindowsNetstatListening(netstatOut).filter(
      (item) => !excludedPorts.has(item.port) && !excludedPids.has(item.pid),
    );
    if (!rawListeners.length) return [];

    const pids = [...new Set(rawListeners.map((l) => l.pid))].filter((pid) => Number.isSafeInteger(pid) && pid > 0);
    let procInfoMap = new Map<number, ProcessMeta>();
    try {
      const filterExpr = pids.map((pid) => `ProcessId=${pid}`).join(" OR ");
      const { stdout } = await execFileAsync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Get-CimInstance Win32_Process -Filter '${filterExpr}' | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress`,
        ],
        { timeout: 2500, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      );
      procInfoMap = parseWindowsProcessJson(stdout);
    } catch {
      try {
        const { stdout } = await execFileAsync("tasklist", ["/FO", "CSV", "/NH"], {
          timeout: 2000,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
        });
        for (const [pid, name] of parseWindowsTasklistCsv(stdout)) {
          procInfoMap.set(pid, { pid, ppid: 0, name, commandLine: "" });
        }
      } catch {
        // Best-effort process enrichment.
      }
    }

    if (process.ppid > 1) {
      const parentMeta = procInfoMap.get(process.ppid);
      if (parentMeta && isRamulusSupervisorCommand(parentMeta.commandLine)) {
        excludedPids.add(process.ppid);
      }
    }

    const unique = new Map<string, ListeningSocketRow>();
    for (const item of rawListeners) {
      const k = `${item.pid}:${item.port}`;
      const existing = unique.get(k);
      if (!existing || (existing.host === "[::1]" && item.host === "127.0.0.1")) {
        unique.set(k, item);
      }
    }

    const wsNorm = wsReal ? wsReal.replaceAll("/", "\\").toLowerCase() : null;
    const enriched: EnrichedCandidate[] = [];
    for (const item of unique.values()) {
      const info = procInfoMap.get(item.pid);
      const procName = info?.name ? info.name.replace(/\.exe$/iu, "") : item.process;
      const commandLine = info?.commandLine ?? "";
      const ppid = info?.ppid ?? 0;
      const cmdNorm = commandLine.replaceAll("/", "\\").toLowerCase();
      const workspaceMatch = Boolean(wsNorm && cmdNorm.includes(wsNorm));
      const cwd = workspaceMatch && wsReal ? wsReal : "";

      if (
        shouldIgnoreDevServerCandidate({
          pid: item.pid,
          ppid,
          process: procName,
          commandLine,
          cwd,
          host: item.host,
          port: item.port,
          workspaceMatch,
          excludedPorts,
          excludedPids,
        })
      ) {
        continue;
      }

      const { framework, isKnownDevServer } = detectDevServerFramework(procName, commandLine);
      enriched.push({
        ...item,
        process: procName,
        ppid,
        commandLine,
        cwd,
        workspaceMatch,
        framework,
        isKnownDevServer,
      });
    }

    return enriched
      .sort(
        (a, b) =>
          Number(b.workspaceMatch) - Number(a.workspaceMatch) ||
          Number(b.isKnownDevServer) - Number(a.isKnownDevServer) ||
          a.port - b.port,
      )
      .slice(0, MAX_PROBE_CANDIDATES);
  }
}
