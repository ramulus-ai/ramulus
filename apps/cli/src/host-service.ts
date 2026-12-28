import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type {
  LocalHostAction,
  LocalHostDiagnostics,
  LocalHostOperation,
  LocalHostRecoveryStrategy,
} from "@ramulus/host-service";
import { createLocalHostControl } from "@ramulus/host-service/client";
import { cliText } from "./i18n.ts";

function reportOperation(op: LocalHostOperation) {
  console.log(`${cliText("Local Host", "本机 Host")} · ${op.action} · ${op.outcome} · ${op.id}`);
  for (const step of op.steps) {
    console.log(
      `  ${step.action}: ${step.state}${step.instanceId ? ` · ${step.instanceId}` : ""}${step.message ? ` · ${step.message}` : ""}`,
    );
  }
}

function reportDiagnostics(diag: LocalHostDiagnostics) {
  console.log(`  ${cliText("Diagnosis", "诊断结论")} ${diag.issue}${diag.summary ? ` · ${diag.summary}` : ""}`);
  if (diag.autoFallbackFromPort != null && diag.autoFallbackFromPort !== diag.port) {
    console.log(
      cliText(
        `  Auto-fallback port ${diag.port} (default port ${diag.autoFallbackFromPort})`,
        `  自动回退 当前端口 ${diag.port}（原默认端口 ${diag.autoFallbackFromPort}）`,
      ),
    );
  }
  if (diag.occupant) {
    const occ = diag.occupant;
    const owner = occ.isRamulusHost ? `Ramulus Host${occ.ramulusHome ? ` (${occ.ramulusHome})` : ""}` : occ.processName;
    console.log(
      `  ${cliText("Port occupant", "端口占用")} ${owner} · PID ${occ.pid}${occ.supervisorPid ? ` (supervisor ${occ.supervisorPid})` : ""}${occ.sameUser ? "" : cliText(" · different OS user", " · 其他系统用户")}`,
    );
  }
  if (diag.recoveryOptions.length > 0) {
    console.log(cliText("  Suggested recovery options:", "  建议恢复方案："));
    for (const opt of diag.recoveryOptions) {
      if (opt.strategy === "switch_port") {
        console.log(
          `    - ramulus host recover switch-port${opt.port ? ` --port ${opt.port}` : ""}${opt.recommended ? cliText(" (recommended)", " (推荐)") : ""}`,
        );
      } else if (opt.strategy === "takeover_port") {
        console.log(
          `    - ramulus host recover takeover-port${opt.targetPid ? ` --pid ${opt.targetPid}` : ""} ${cliText("(stop competing Ramulus Host owned by current user)", "(停止竞争的本用户 Ramulus Host)")}`,
        );
      } else if (opt.strategy === "reset_and_start") {
        console.log(`    - ramulus host recover reset${opt.recommended ? cliText(" (recommended)", " (推荐)") : ""}`);
      }
    }
  }
  if (diag.recentLogs.length > 0) {
    console.log(cliText("  Recent logs (redacted):", "  最近日志（已脱敏）："));
    for (const line of diag.recentLogs.slice(-8)) {
      console.log(`    ${line}`);
    }
  }
}

const actionOf = (value: string | undefined): LocalHostAction | null =>
  value === "start" || value === "stop" || value === "restart" ? value : null;

const strategyOf = (value: string | undefined): LocalHostRecoveryStrategy | null => {
  if (value === "switch-port" || value === "switch_port") return "switch_port";
  if (value === "takeover-port" || value === "takeover_port") return "takeover_port";
  if (value === "reset" || value === "reset-and-start" || value === "reset_and_start") return "reset_and_start";
  return null;
};

export function resolveCliLocalHostEntry(
  fromDir: string = import.meta.dirname,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string {
  const override = env.RAMULUS_HOST_ENTRY?.trim();
  if (override) return resolve(override);

  // Packaged layout: `Resources/cli/main.mjs` or `Resources/cli/chunks/*.mjs` -> `Resources/host/main.mjs`.
  // Monorepo layout: `apps/cli/src/host-service.ts` -> `apps/host/src/main.ts`.
  let cursor = resolve(fromDir);
  for (let depth = 0; depth <= 3; depth += 1) {
    const packagedHost = join(cursor, "host", "main.mjs");
    if (exists(packagedHost)) return packagedHost;
    const sourceHost = join(cursor, "host", "src", "main.ts");
    if (exists(sourceHost)) return sourceHost;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  return resolve(fromDir, "../../host/src/main.ts");
}

function cliHostControl(env: NodeJS.ProcessEnv) {
  return createLocalHostControl(resolveCliLocalHostEntry(import.meta.dirname, env), env);
}

/** Read-only entry for the npm launcher. Use the same authenticated observation as host status. */
export function createCliStatusReader(env: NodeJS.ProcessEnv) {
  const control = cliHostControl(env);
  return () => control.status();
}

export async function runLocalHostCommand(args: string[]): Promise<boolean> {
  const json = args.includes("--json");
  const filtered = args.filter((part) => part !== "--json");
  const [cmd] = filtered;
  if (
    cmd !== "status" &&
    cmd !== "doctor" &&
    cmd !== "recover" &&
    cmd !== "review" &&
    cmd !== "apply" &&
    cmd !== "original" &&
    cmd !== "restart" &&
    cmd !== "compact-db"
  ) {
    return false;
  }
  if (cmd === "compact-db") {
    const hostArgs = [resolveCliLocalHostEntry(), "--compact-db", "--json"];
    for (let i = 1; i < filtered.length; i += 1) {
      const flag = filtered[i];
      if (flag === "--dry-run" || flag === "--prune-backups" || flag === "--skip-lease") {
        hostArgs.push(flag);
      } else if (flag === "--data-dir" || flag === "--db") {
        const value = filtered[++i];
        if (!value || value.startsWith("--")) {
          throw new Error(
            cliText(
              `Missing value for ${flag}. Usage: ramulus host compact-db [--dry-run] [--prune-backups] [--data-dir <dir>] [--db <path>] [--json]`,
              `缺少 ${flag} 参数值。用法：ramulus host compact-db [--dry-run] [--prune-backups] [--data-dir <dir>] [--db <path>] [--json]`,
            ),
          );
        }
        hostArgs.push(flag, value);
      } else {
        throw new Error(
          cliText(
            `Unknown option: ${flag}. Usage: ramulus host compact-db [--dry-run] [--prune-backups] [--data-dir <dir>] [--db <path>] [--json]`,
            `未知参数：${flag}。用法：ramulus host compact-db [--dry-run] [--prune-backups] [--data-dir <dir>] [--db <path>] [--json]`,
          ),
        );
      }
    }
    const res = spawnSync(process.execPath, hostArgs, {
      env: process.env,
      encoding: "utf8",
    });
    const rawOut = (res.stdout ?? "").trim();
    let parsed: Record<string, unknown> | null = null;
    if (rawOut) {
      try {
        const lastLine = rawOut.split("\n").at(-1) ?? rawOut;
        parsed = JSON.parse(lastLine) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }
    if (res.status !== 0) {
      const errMsg =
        (typeof parsed?.error === "string" && parsed.error) ||
        (res.stderr ?? "").trim() ||
        res.error?.message ||
        cliText("Host database compaction failed", "Host 数据库压缩失败");
      if (json) {
        console.log(JSON.stringify({ ok: false, error: errMsg }));
        process.exitCode = 1;
        return true;
      }
      throw new Error(errMsg);
    }
    if (!parsed) {
      throw new Error(cliText("Unexpected empty response from Host compaction", "Host 压缩返回空结果"));
    }
    if (json) {
      console.log(JSON.stringify(parsed));
    } else {
      const mb = (v: unknown) => `${(Number(v || 0) / (1024 * 1024)).toFixed(1)} MiB`;
      const isDry = parsed.dryRun === true;
      console.log(
        cliText(
          `${isDry ? "[dry-run] " : ""}Local Host DB compacted · ${String(parsed.dbPath ?? "host.db")}`,
          `${isDry ? "[试运行] " : ""}本机 Host 数据库压缩完成 · ${String(parsed.dbPath ?? "host.db")}`,
        ),
      );
      console.log(
        cliText(
          `  Size ${mb(parsed.bytesBefore)} -> ${mb(parsed.bytesAfter)} (${isDry ? "estimated saving" : "saved"} ${mb(parsed.bytesSaved)})`,
          `  体积 ${mb(parsed.bytesBefore)} -> ${mb(parsed.bytesAfter)}（${isDry ? "预计可省" : "已释放"} ${mb(parsed.bytesSaved)}）`,
        ),
      );
      console.log(
        cliText(
          `  Tool items compacted ${String(parsed.rowsCompacted ?? 0)}/${String(parsed.rowsScanned ?? 0)} (${mb(parsed.itemBytesSaved)}) · auto_vacuum ${String(parsed.autoVacuumBefore ?? 0)} -> ${String(parsed.autoVacuumAfter ?? 0)} · freelist ${String(parsed.freelistBefore ?? 0)} -> ${String(parsed.freelistAfter ?? 0)}`,
          `  工具记录压缩 ${String(parsed.rowsCompacted ?? 0)}/${String(parsed.rowsScanned ?? 0)}（${mb(parsed.itemBytesSaved)}）· auto_vacuum ${String(parsed.autoVacuumBefore ?? 0)} -> ${String(parsed.autoVacuumAfter ?? 0)} · 空闲页 ${String(parsed.freelistBefore ?? 0)} -> ${String(parsed.freelistAfter ?? 0)}`,
        ),
      );
      if (Number(parsed.backupsPruned ?? 0) > 0) {
        console.log(
          cliText(
            `  Pre-migration backups ${isDry ? "eligible" : "pruned"}: ${String(parsed.backupsPruned)} (${mb(parsed.backupsBytesFreed)})`,
            `  迁移前旧备份${isDry ? "可清理" : "已清理"}：${String(parsed.backupsPruned)} 个（${mb(parsed.backupsBytesFreed)}）`,
          ),
        );
      }
      console.log(
        cliText(`  Duration ${String(parsed.durationMs ?? 0)}ms`, `  耗时 ${String(parsed.durationMs ?? 0)}ms`),
      );
    }
    return true;
  }
  const control = cliHostControl(process.env);
  switch (cmd) {
    case "status":
    case "doctor": {
      if (filtered.length > 1) {
        throw new Error(cliText(`Usage: ramulus host ${cmd} [--json]`, `用法：ramulus host ${cmd} [--json]`));
      }
      const status = cmd === "doctor" ? await control.diagnose() : await control.status();
      if (json) console.log(JSON.stringify(status));
      else {
        console.log(`${cliText("Local Host", "本机 Host")} · ${status.state} · ${status.baseUrl}`);
        console.log(
          cliText(
            `  Home ${status.home} · Auto-start ${status.startup}`,
            `  主目录 ${status.home} · 自动启动 ${status.startup}`,
          ),
        );
        if (status.instance) {
          console.log(`  ${cliText("Instance", "实例")} ${status.instance.id} · ${status.instance.version}`);
        }
        if (status.deferredRestart) {
          console.log(
            cliText(
              `  Deferred restart scheduled (waiting for ${status.deferredRestart.activeAgents} running / ${status.deferredRestart.pendingAgents} pending Agents)`,
              `  待空闲重启 已排期（等待 ${status.deferredRestart.activeAgents} 个运行中 / ${status.deferredRestart.pendingAgents} 个待处理 Agent 完成）`,
            ),
          );
          for (const ag of status.deferredRestart.activeAgentSummaries ?? []) {
            console.log(`    - [${ag.executor}] ${ag.title || ag.id} (${ag.state})`);
          }
        }
        if (status.message) console.log(`  ${status.message}`);
        if (status.diagnostics && (cmd === "doctor" || status.diagnostics.issue !== "none")) {
          reportDiagnostics(status.diagnostics);
        }
        if (status.operation) reportOperation(status.operation);
      }
      break;
    }
    case "recover": {
      const strategy = strategyOf(filtered[1]);
      if (!strategy) {
        throw new Error(
          cliText(
            "Usage: ramulus host recover <switch-port|takeover-port|reset> [--port <1024-65535>] [--pid <pid>] [--json]",
            "用法：ramulus host recover <switch-port|takeover-port|reset> [--port <1024-65535>] [--pid <pid>] [--json]",
          ),
        );
      }
      let port: number | undefined;
      let expectedPid: number | undefined;
      for (let i = 2; i < filtered.length; i += 1) {
        const flag = filtered[i];
        if (flag === "--port") {
          const raw = filtered[++i];
          const parsed = Number(raw);
          if (!raw || !Number.isSafeInteger(parsed) || parsed < 1024 || parsed > 65535) {
            throw new Error(
              cliText("--port must be an integer between 1024 and 65535", "--port 必须是 1024-65535 之间的整数"),
            );
          }
          port = parsed;
        } else if (flag === "--pid") {
          const raw = filtered[++i];
          const parsed = Number(raw);
          if (!raw || !Number.isSafeInteger(parsed) || parsed < 1) {
            throw new Error(cliText("--pid must be a positive integer", "--pid 必须是正整数"));
          }
          expectedPid = parsed;
        } else {
          throw new Error(cliText(`Unknown option: ${flag}`, `未知参数：${flag}`));
        }
      }
      const result = await control.recover({
        strategy,
        ...(port !== undefined ? { port } : {}),
        ...(expectedPid !== undefined ? { expectedPid } : {}),
      });
      if (json) console.log(JSON.stringify(result));
      else {
        console.log(
          `${cliText("Local Host recovery", "本机 Host 恢复")} · ${result.strategy} · ${result.ok ? cliText("succeeded", "成功") : cliText("incomplete", "未完成")} · ${result.baseUrl}`,
        );
        if (result.previousBaseUrl !== result.baseUrl) {
          console.log(`  ${cliText("Address switched", "地址已切换")} ${result.previousBaseUrl} -> ${result.baseUrl}`);
        }
        if (result.message) console.log(`  ${result.message}`);
        if (result.status.diagnostics && result.status.diagnostics.issue !== "none") {
          reportDiagnostics(result.status.diagnostics);
        }
        if (result.operation) reportOperation(result.operation);
      }
      if (!result.ok) process.exitCode = 1;
      break;
    }
    case "review": {
      if (filtered.length > 2) {
        throw new Error(cliText("Too many arguments for local Host service command", "本机 Host 服务命令参数过多"));
      }
      const action = actionOf(filtered[1]);
      if (!action) {
        throw new Error(
          cliText(
            "Usage: ramulus host review <start|stop|restart> [--json]",
            "用法：ramulus host review <start|stop|restart> [--json]",
          ),
        );
      }
      const review = await control.review(action);
      if (json) console.log(JSON.stringify(review));
      else {
        console.log(`${cliText("Review local Host", "核对本机 Host")} · ${action} · ${review.target.home}`);
        if (review.target.instance) {
          console.log(
            `  ${cliText("Instance", "实例")} ${review.target.instance.id} · ${review.target.instance.version}`,
          );
          const busyNoteEn =
            (review.impact.busyJobs ?? 0) > 0 ? `, ${review.impact.busyJobs} active background jobs` : "";
          const busyNoteZh = (review.impact.busyJobs ?? 0) > 0 ? `，${review.impact.busyJobs} 个活跃后台任务` : "";
          console.log(
            cliText(
              `  Observed ${review.impact.activeAgents ?? "unknown"} running Agents, ${review.impact.pendingAgents ?? "unknown"} pending${busyNoteEn}. Coverage may be incomplete.`,
              `  已观察到 ${review.impact.activeAgents ?? "未知"} 个运行中的 Agent，${review.impact.pendingAgents ?? "未知"} 个待处理${busyNoteZh}。覆盖不完整。`,
            ),
          );
          for (const ag of review.impact.activeAgentSummaries ?? []) {
            console.log(`    - [${ag.executor}] ${ag.title || ag.id} (${ag.state})`);
          }
        }
        if (review.target.candidate && action !== "stop") {
          console.log(
            `  ${cliText("Entry", "启动入口")} ${review.target.candidate.entry} · ${review.target.candidate.revision}`,
          );
        }
        if (action === "restart" && (review.impact.activeAgents ?? 0) > 0) {
          console.log(
            cliText(
              "  To avoid interrupting active sessions, run: ramulus host restart --when-idle",
              "  若不想中断运行中的会话，可执行 ramulus host restart --when-idle",
            ),
          );
        }
        console.log(
          cliText(`  To confirm, run: ramulus host apply ${review.id}`, `  确认后执行 ramulus host apply ${review.id}`),
        );
      }
      break;
    }
    case "restart": {
      const rest = filtered.slice(1);
      const cancelDeferred = rest.includes("--cancel-deferred");
      const whenIdle = rest.includes("--when-idle") || !cancelDeferred;
      const unknown = rest.filter((flag) => flag !== "--when-idle" && flag !== "--cancel-deferred");
      if (unknown.length > 0) {
        throw new Error(
          cliText(
            "Usage: ramulus host restart [--when-idle | --cancel-deferred] [--json]",
            "用法：ramulus host restart [--when-idle | --cancel-deferred] [--json]",
          ),
        );
      }
      if (cancelDeferred) {
        const status = await control.cancelDeferredRestart();
        if (json) console.log(JSON.stringify(status));
        else {
          console.log(
            `${cliText("Local Host", "本机 Host")} · ${cliText("cancelled deferred restart", "已取消待空闲重启")} · ${status.state}`,
          );
        }
        break;
      }
      if (!whenIdle) break;
      const result = await control.deferRestart({ reason: "operator" });
      if (json) console.log(JSON.stringify(result));
      else if (result.mode === "immediate" && result.operation) {
        reportOperation(result.operation);
      } else if (result.mode === "skipped") {
        console.log(
          cliText(
            `Local Host · skipped deferred restart (${result.skipReason ?? "not_eligible"})`,
            `本机 Host · 已跳过排期重启（${result.skipReason ?? "not_eligible"}）`,
          ),
        );
      } else if (result.deferred) {
        const busyNoteEn =
          (result.deferred.busyJobs ?? 0) > 0 ? ` / ${result.deferred.busyJobs} active background jobs` : "";
        const busyNoteZh = (result.deferred.busyJobs ?? 0) > 0 ? ` / ${result.deferred.busyJobs} 个活跃后台任务` : "";
        console.log(
          cliText(
            `Local Host · deferred restart scheduled (waiting for ${result.deferred.activeAgents} running / ${result.deferred.pendingAgents} pending Agents${busyNoteEn})`,
            `本机 Host · 已排期待空闲重启（等待 ${result.deferred.activeAgents} 个运行中 / ${result.deferred.pendingAgents} 个待处理 Agent${busyNoteZh} 完成）`,
          ),
        );
        for (const ag of result.deferred.activeAgentSummaries ?? []) {
          console.log(`  - [${ag.executor}] ${ag.title || ag.id} (${ag.state})`);
        }
        console.log(
          cliText(
            "  Run 'ramulus host restart --cancel-deferred' to cancel, or 'ramulus host review restart' to restart now.",
            "  可随时执行 ramulus host restart --cancel-deferred 取消，或 ramulus host review restart 立即重启",
          ),
        );
      }
      break;
    }
    case "apply":
    case "original": {
      if (filtered.length > 2) {
        throw new Error(cliText("Too many arguments for local Host service command", "本机 Host 服务命令参数过多"));
      }
      const param = filtered[1];
      if (!param) {
        throw new Error(cliText(`Usage: ramulus host ${cmd} <id> [--json]`, `用法：ramulus host ${cmd} <id> [--json]`));
      }
      const operation = cmd === "apply" ? await control.apply({ id: param }) : await control.operation(param);
      if (!operation) {
        throw new Error(cliText("Local Host operation not found", "没有找到本机 Host 原操作"));
      }
      if (json) console.log(JSON.stringify(operation));
      else reportOperation(operation);
      break;
    }
  }
  return true;
}
