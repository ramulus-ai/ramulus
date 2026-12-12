// Agent lifecycle, multi-level recursive delegation, DAG assignments, structured reports,
// cross-Agent Q&A, SSE blocking wait, compact conversation reads, search, and Graph queries.
import {
  type ContextBundle,
  ContextCarryPreset,
  ContextRef,
  contextRefFromRamulusUri,
  GuidanceScenario,
  normalizeAgentIdInput,
  PermissionMode,
  type ReportArtifact,
  type ReportFinding,
} from "@ramulus/core";
import { z } from "zod";
import {
  flagBool,
  flagInt,
  flagList,
  flagStr,
  parseDurationMs,
  readJsonInput,
  readTextOption,
} from "../framework/args.ts";
import {
  isAgentMode,
  requireHostMethod,
  resolveSingleTarget,
  resolveTargets,
  waitUntilHostEvent,
} from "../framework/client.ts";
import {
  assertReceiptAccepted,
  CliError,
  EXIT_AUTH,
  EXIT_CONFLICT,
  EXIT_NOT_FOUND,
  EXIT_USAGE,
} from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { formatSearchQualifier } from "./history.ts";

function buildContextBundle(
  parsed: Parameters<typeof flagStr>[0],
  fallbackObjective?: string,
  defaultWorkspaceId?: string,
): ContextBundle {
  const fromJson = readJsonInput(parsed);
  if (fromJson && typeof fromJson === "object" && "objective" in (fromJson as Record<string, unknown>)) {
    const obj = fromJson as Record<string, unknown>;
    return {
      objective: String(obj.objective ?? ""),
      background: typeof obj.background === "string" ? obj.background : "",
      decisions: Array.isArray(obj.decisions) ? obj.decisions.map(String) : [],
      constraints: Array.isArray(obj.constraints) ? obj.constraints.map(String) : [],
      acceptanceCriteria: Array.isArray(obj.acceptanceCriteria) ? obj.acceptanceCriteria.map(String) : [],
      refs: Array.isArray(obj.refs) ? (obj.refs as ContextBundle["refs"]) : [],
      ...(typeof obj.expectedReportFormat === "string" ? { expectedReportFormat: obj.expectedReportFormat } : {}),
    };
  }
  const objective = flagStr(parsed, "objective") ?? readTextOption(parsed, fallbackObjective);
  if (!objective) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "missing_objective",
      message: "Provide --objective <text>, --text-file <file>, or --input <bundle.json>",
    });
  }
  const rawRefs = flagList(parsed, "ref");
  const refs: ContextBundle["refs"] = [];
  for (const raw of rawRefs) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("{")) {
      let jsonVal: unknown;
      try {
        jsonVal = JSON.parse(trimmed);
      } catch {
        throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_ref", message: `Invalid JSON in --ref: ${trimmed}` });
      }
      const parsedRef = ContextRef.safeParse(jsonVal);
      if (!parsedRef.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_ref",
          message: `Invalid ContextRef in --ref: ${parsedRef.error.issues[0]?.message ?? "schema mismatch"}`,
        });
      }
      refs.push(parsedRef.data);
      continue;
    }
    if (/^ramulus:\/\//i.test(trimmed)) {
      const fromUri = contextRefFromRamulusUri(trimmed, { workspaceId: defaultWorkspaceId });
      if (!fromUri) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_ref",
          message: `Cannot convert --ref URI "${trimmed}" into a ContextRef (check required workspace/assignment/host parameters).`,
        });
      }
      refs.push(fromUri);
      continue;
    }
    if (trimmed.startsWith("report:")) {
      const [assignmentId, reportId] = trimmed.slice("report:".length).split(":");
      if (!assignmentId || !reportId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_ref",
          message: "Use --ref report:<assignmentId>:<reportId>",
        });
      }
      refs.push({ kind: "report", assignmentId, reportId });
      continue;
    }
    if (trimmed.startsWith("artifact:")) {
      const rest = trimmed.slice("artifact:".length).trim();
      const eq = rest.indexOf("=");
      const label = eq > 0 ? rest.slice(0, eq).trim() : rest;
      const uriOrPath = eq > 0 ? rest.slice(eq + 1).trim() : rest;
      if (!uriOrPath) continue;
      refs.push({ kind: "artifact", label: label || uriOrPath, uriOrPath });
      continue;
    }
    const filePath = trimmed.startsWith("file:") ? trimmed.slice("file:".length).trim() : trimmed;
    if (!defaultWorkspaceId) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_ref",
        message: "Provide --workspace when using shorthand file --ref",
      });
    }
    refs.push({ kind: "file", workspaceId: defaultWorkspaceId, path: filePath });
  }
  return {
    objective,
    background: flagStr(parsed, "background") ?? "",
    decisions: flagList(parsed, "decision"),
    constraints: flagList(parsed, "constraint"),
    acceptanceCriteria: flagList(parsed, "criterion"),
    refs,
  };
}

export function registerAgentOrchestrationCommands(registry: CommandRegistry): void {
  // ── agent ──
  registry.register({
    family: "agent",
    subcommand: "list",
    summary: "List Agents (supports --workspace, --state, --archived, --all-hosts)",
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, env }) => {
      const wsFilter = flagStr(parsed, "workspace");
      const stateFilter = flagStr(parsed, "state");
      const includeArchived = flagBool(parsed, "archived");
      const targets = await resolveTargets(parsed, env);
      try {
        const rows = (
          await Promise.all(
            targets.map(async (t) => {
              const snap = await t.client.snapshot();
              return snap.agents
                .filter(
                  (a) =>
                    (includeArchived || !a.archived) &&
                    (!wsFilter || a.workspaceId === wsFilter) &&
                    (!stateFilter || a.state === stateFilter),
                )
                .map((a) => ({ ...a, hostLabel: t.label, hostId: snap.host.id }));
            }),
          )
        ).flat();
        return {
          data: rows,
          renderText: () =>
            rows
              .map(
                (a) =>
                  `${a.id.padEnd(18)} ${a.state.padEnd(11)} ${(a.executor ?? "").padEnd(10)} ${(a.profile ?? "—").padEnd(13)} ${a.title}`,
              )
              .join("\n"),
        };
      } finally {
        for (const t of targets) t.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "show",
    summary: "Show detailed metadata for one Agent",
    usage: "ramulus agent show <agentId> [--json]",
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const rawId = args[0] ?? flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID;
      const id = rawId ? normalizeAgentIdInput(rawId) : "";
      if (!id)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent show <agentId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const ctx = await requireHostMethod(target.client, "agentContext")(id);
        return {
          data: ctx,
          renderText: () =>
            `${ctx.agentId} · ${ctx.title}\nstate=${ctx.state} executor=${ctx.executor} model=${ctx.model ?? "default"} effort=${ctx.effort ?? "default"} workspace=${ctx.workspaceName} (${ctx.branch ?? "no-git"})`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "context",
    summary: "Inspect an Agent's adopted Snapshot (Suite/Profile/Skills/L0 tokens), access scope, and latest Report",
    usage: "ramulus agent context [agentId] [--json]",
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, args, env }) => {
      const rawId = args[0] ?? flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID;
      const id = rawId ? normalizeAgentIdInput(rawId) : "";
      if (!id)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide <agentId> or set RAMULUS_AGENT_ID",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const ctx = await requireHostMethod(target.client, "agentContext")(id);
        return {
          data: ctx,
          renderText: () =>
            [
              `Agent:   ${ctx.agentId} (${ctx.title}) [${ctx.state}]`,
              `Suite:   ${ctx.adoption?.suite?.name ?? "none"} · Profile: ${ctx.adoption?.profile?.name ?? "none"}`,
              ctx.adoption
                ? `Guidance: ${ctx.adoption.guidanceScenario} · L0: ~${ctx.adoption.l0Tokens} tokens${ctx.adoption.systemRouter ? " · Router: ramulus-env" : ""}`
                : "Guidance: none",
              `Skills:   ${ctx.adoption?.skills.map((s) => s.name).join(", ") || "none"}`,
              `Access:  mode=${ctx.permissionMode} depth=${ctx.access.depth}${ctx.access.allowedPeerHostIds.length ? ` peers=${ctx.access.allowedPeerHostIds.join(",")}` : ""}${ctx.access.scopeFence ? ` fence=${ctx.access.scopeFence.kind}` : ""}`,
              `Report:  ${ctx.latestReport ? `${ctx.latestReport.status} — ${ctx.latestReport.summary.slice(0, 120)}` : "none"}`,
            ].join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "create",
    summary: "Create and launch a new Agent (supports --permission-mode, --suite, --profile, --parent)",
    usage:
      "ramulus agent create --workspace <wsId> --executor <exec> [--model <id>] [--effort <lvl>] [--permission <read-only|ask|auto|full>] [--suite <name>] [--profile <name>] <prompt>",
    flags: [
      { name: "workspace", type: "string", required: true, description: "Target Workspace ID" },
      { name: "executor", type: "string", required: true, description: "Executor ID (e.g. codex, claude, pi)" },
      {
        name: "model",
        type: "string",
        description: "Optional model ID override (inherits parent on same executor when --parent is set)",
      },
      {
        name: "effort",
        type: "string",
        description: "Optional reasoning effort override (inherits parent on same executor when --parent is set)",
      },
      {
        name: "permission-mode",
        aliases: ["permission"],
        type: "string",
        description: "Permission mode: read-only | ask | auto | full (alias --permission)",
      },
      { name: "suite", type: "string", description: "Self-contained Suite package name" },
      { name: "profile", type: "string", description: "Self-contained Role Profile package name" },
      {
        name: "scenario",
        type: "string",
        description: "Optional guidance scenario: default | spec | orchestration | browser | computer",
      },
      {
        name: "browser-session",
        type: "string",
        description: "Optional bound Browser session ID (sets browser Co-Pilot context)",
      },
      {
        name: "computer-session",
        type: "string",
        description: "Optional bound Computer session ID (sets computer Co-Pilot context)",
      },
      { name: "parent", type: "string", description: "Optional same-workspace parent Agent ID" },
      { name: "allow-peer", type: "string[]", description: "Host ID this Agent may dispatch to (operator only)" },
      { name: "fast", type: "boolean", description: "Enable fast mode if supported by executor" },
      {
        name: "carried-context-from",
        type: "string",
        description: "Source Agent ID whose ContextBundle should be attached on turn 0",
      },
      { name: "preset", type: "string", description: "Carried context budget preset: compact | standard | full" },
      { name: "text", aliases: ["prompt"], type: "string", description: "Initial prompt" },
      { name: "text-file", type: "string", description: "Read initial prompt from file (or - for stdin)" },
      { name: "stdin", type: "boolean", description: "Read initial prompt from stdin" },
    ],
    mutating: true,
    requiredCapabilities: ["agent.spawn"],
    handler: async ({ parsed, args, env }) => {
      const workspaceId = flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      const executor = flagStr(parsed, "executor");
      const text = readTextOption(parsed, args.join(" ").trim() || undefined);
      if (!workspaceId || !executor || !text) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent create --workspace <wsId> --executor <exec> <prompt>",
        });
      }
      const permRaw = flagStr(parsed, "permission-mode", "permission") ?? "auto";
      const parsedPerm = PermissionMode.safeParse(permRaw);
      if (!parsedPerm.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_permission_mode",
          message: `Invalid --permission-mode "${permRaw}". Expected ${PermissionMode.options.join(" | ")}.`,
        });
      }
      const permissionMode = parsedPerm.data;
      const scenarioRaw = flagStr(parsed, "scenario");
      let guidanceScenario: GuidanceScenario | undefined;
      if (scenarioRaw) {
        const parsedScenario = GuidanceScenario.safeParse(scenarioRaw);
        if (!parsedScenario.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_scenario",
            message: `Invalid --scenario "${scenarioRaw}". Expected ${GuidanceScenario.options.join(" | ")}.`,
          });
        }
        guidanceScenario = parsedScenario.data;
      }
      const browserSessionId = flagStr(parsed, "browser-session") ?? null;
      const computerSessionId = flagStr(parsed, "computer-session") ?? null;
      const carriedSourceId = flagStr(parsed, "carried-context-from");
      const presetRaw = flagStr(parsed, "preset");
      let carriedPreset: ContextCarryPreset | undefined;
      if (presetRaw) {
        const parsedPreset = ContextCarryPreset.safeParse(presetRaw);
        if (!parsedPreset.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_preset",
            message: `Invalid --preset "${presetRaw}". Expected compact | standard | full.`,
          });
        }
        carriedPreset = parsedPreset.data;
      }
      const allowedPeerHostIds = flagList(parsed, "allow-peer");
      if (allowedPeerHostIds.length && isAgentMode(env)) {
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Peer authorization requires the Host operator",
        });
      }
      if (allowedPeerHostIds.length && permissionMode === "read-only") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "read_only_peer_forbidden",
          message: "Read-only Agents cannot be authorized to dispatch to Peer Hosts",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.create",
            {
              workspaceId,
              executor,
              model: flagStr(parsed, "model") ?? null,
              effort: flagStr(parsed, "effort") ?? null,
              ...(flagBool(parsed, "fast") ? { fast: true } : {}),
              permissionMode,
              parentId: flagStr(parsed, "parent") ?? null,
              ...(guidanceScenario ? { guidanceScenario } : {}),
              ...(browserSessionId ? { browserSessionId } : {}),
              ...(computerSessionId ? { computerSessionId } : {}),
              text,
              mentions: [],
              profile: flagStr(parsed, "profile") ?? null,
              suite: flagStr(parsed, "suite") ?? null,
              ...(allowedPeerHostIds.length ? { allowedPeerHostIds } : {}),
              ...(carriedSourceId
                ? {
                    carriedContext: {
                      sourceAgentId: carriedSourceId,
                      ...(carriedPreset ? { preset: carriedPreset } : {}),
                    },
                  }
                : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "agent create",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "send",
    summary: "Send a message or steer an active Agent",
    usage: "ramulus agent send <agentId> [--mode queue|steer] <text>",
    mutating: true,
    requiredCapabilities: ["agent.control"],
    handler: async ({ parsed, args, env }) => {
      const [agentId, ...rest] = args;
      const rawId = agentId ?? flagStr(parsed, "agent");
      const id = rawId ? normalizeAgentIdInput(rawId) : "";
      const text = readTextOption(parsed, rest.join(" ").trim() || undefined);
      if (!id || !text)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent send <agentId> <text>",
        });
      const mode = flagStr(parsed, "mode") === "steer" ? "steer" : "queue";
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.send",
            { agentId: id, text, mentions: [], mode },
            flagStr(parsed, "command-id"),
          ),
          "agent send",
        );
        return { data: receipt.result ?? { agentId: id, sent: true }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "read",
    summary: "Read compact conversation turns/messages for an Agent (bounded by --tail)",
    usage: "ramulus agent read <agentId> [--tail 10] [--json]",
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const rawId = args[0] ?? flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID;
      const id = rawId ? normalizeAgentIdInput(rawId) : "";
      if (!id)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent read <agentId>",
        });
      const tail = flagInt(parsed, "tail") ?? 20;
      const target = await resolveSingleTarget(parsed, env);
      try {
        const conv = await target.client.conversation(id);
        const items = conv.items.slice(-tail);
        return {
          data: { agentId: id, turnCount: conv.turns.length, totalItems: conv.items.length, items },
          renderText: () =>
            items
              .map((i) => {
                if (i.kind === "user_message" || i.kind === "agent_message") return `[${i.kind}] ${i.text}`;
                if (i.kind === "agent_report") return `[report:${i.status}] ${i.summary}`;
                if (i.kind === "delegation") return `[delegation:${i.status}] ${i.title} (${i.scope})`;
                if (i.kind === "cross_question") return `[question:${i.status}] ${i.question}`;
                if (i.kind === "tool_call") return `[tool:${i.status}] ${i.title}`;
                return `[${i.kind}]`;
              })
              .join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "wait",
    summary: "Block via Host SSE until Agent(s) settle or request attention (zero polling)",
    usage: "ramulus agent wait <agentIds...> [--mode any|all] [--until settled|attention] [--timeout 300s] [--json]",
    flags: [
      { name: "agent", type: "string[]", description: "Agent ID to wait for (repeatable)" },
      { name: "mode", type: "string", description: "Wait mode: all (default) | any" },
      { name: "until", type: "string", description: "Stop condition: settled (default) | attention" },
      { name: "timeout", type: "string", description: "Max wait duration (default 300s, e.g. 30s, 5m)" },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const requested = new Set(args.length ? args : flagList(parsed, "agent"));
      const ids = [...requested];
      if (!ids.length)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent wait <agentId...>",
        });
      const mode = flagStr(parsed, "mode") === "any" ? "any" : "all";
      const untilKind = flagStr(parsed, "until") ?? "settled";
      const timeoutMs = parseDurationMs(flagStr(parsed, "timeout"), 300_000);
      const isDone = (state: string, attention: string | null) =>
        ["idle", "done", "failed", "interrupted", "unknown"].includes(state) ||
        (untilKind === "attention" && Boolean(attention));

      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const states = new Map<string, { state: string; attention: string | null }>();
        let settled = 0;
        for (const agent of snap.agents) {
          if (!requested.has(agent.id)) continue;
          states.set(agent.id, { state: agent.state, attention: agent.attention });
          if (isDone(agent.state, agent.attention)) settled++;
        }
        for (const id of ids) {
          if (!states.has(id))
            throw new CliError({ exitCode: EXIT_NOT_FOUND, code: "not_found", message: `Agent ${id} not found` });
        }
        const checkAll = () => {
          if (!(mode === "any" ? settled > 0 : settled === ids.length)) return null;
          const entries: [string, { state: string; attention: string | null }][] = [];
          for (const id of ids) {
            const state = states.get(id);
            if (state) entries.push([id, state]);
          }
          return Object.fromEntries(entries);
        };
        const immediate = checkAll();
        if (immediate)
          return { data: { timedOut: false, agents: immediate }, renderText: () => JSON.stringify(immediate) };

        const waited = await waitUntilHostEvent(target.client, {
          since: snap.seq,
          timeoutMs,
          check: (ev) => {
            if (ev.type === "agent.upserted") {
              const previous = states.get(ev.agent.id);
              if (previous) {
                if (isDone(previous.state, previous.attention)) settled--;
                if (isDone(ev.agent.state, ev.agent.attention)) settled++;
                states.set(ev.agent.id, { state: ev.agent.state, attention: ev.agent.attention });
                return checkAll();
              }
            }
            return null;
          },
        });
        if (waited.timedOut) {
          throw new CliError({
            exitCode: EXIT_CONFLICT,
            code: "wait_timeout",
            message: `Timed out waiting for agents (${ids.join(", ")})`,
          });
        }
        return { data: { timedOut: false, agents: waited.result }, renderText: () => JSON.stringify(waited.result) };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "stop",
    summary: "Stop a running Agent (supports --cascade to stop descendant subtree)",
    usage: "ramulus agent stop <agentId> [--cascade]",
    mutating: true,
    requiredCapabilities: ["agent.control"],
    handler: async ({ parsed, args, env }) => {
      const agentId = args[0] ?? flagStr(parsed, "agent");
      if (!agentId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent stop <agentId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.stop",
            { agentId, cascade: flagBool(parsed, "cascade") },
            flagStr(parsed, "command-id"),
          ),
          "agent stop",
        );
        return { data: receipt.result ?? { agentId, stopped: true }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "archive",
    summary: "Archive or restore (--restore) an Agent",
    mutating: true,
    requiredCapabilities: ["agent.control"],
    handler: async ({ parsed, args, env }) => {
      const agentId = args[0] ?? flagStr(parsed, "agent");
      if (!agentId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent archive <agentId> [--restore]",
        });
      const archived = !flagBool(parsed, "restore");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("agent.archive", { agentId, archived }, flagStr(parsed, "command-id")),
          "agent archive",
        );
        return { data: receipt.result ?? { agentId, archived }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "rename",
    summary: "Rename an Agent",
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const [agentId, title] = [args[0] ?? flagStr(parsed, "agent"), args[1] ?? flagStr(parsed, "title")];
      if (!agentId || !title)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent rename <agentId> <title>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("agent.rename", { agentId, title }, flagStr(parsed, "command-id")),
          "agent rename",
        );
        return { data: { agentId, title }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "delegate",
    summary: "Delegate a bounded task to a same-Workspace, sibling-Worktree, or cross-Host Agent",
    usage:
      "ramulus agent delegate --workspace <targetWs> --title <t> --objective <obj> [--executor <exec>] [--profile <role>] [--suite <name>] [--coordination <id>] [--model <id>] [--effort <lvl>] [--permission <ask|auto|full>] [--target-host <peer>] [--gate auto|human|coordinator]",
    flags: [
      {
        name: "workspace",
        aliases: ["target-workspace"],
        type: "string",
        required: true,
        description: "Target Workspace or sibling Worktree ID (alias --target-workspace)",
      },
      {
        name: "executor",
        type: "string",
        description: "Optional Executor ID (defaults to parent Agent's executor when delegating from an Agent)",
      },
      { name: "title", type: "string", description: "Short delegated task title" },
      {
        name: "objective",
        aliases: ["brief"],
        type: "string",
        description: "Bounded task objective (or pass --input <bundle.json>)",
      },
      { name: "background", type: "string", description: "Concise background context for the worker" },
      { name: "decision", type: "string[]", description: "Repeatable key decision constraint" },
      { name: "constraint", type: "string[]", description: "Repeatable hard constraint" },
      { name: "criterion", aliases: ["done-when"], type: "string[]", description: "Repeatable acceptance criterion" },
      { name: "expected-output", type: "string", description: "Expected output format or deliverable description" },
      {
        name: "ref",
        type: "string[]",
        description: "Repeatable structured ref: file|commit|diff|report|agent|artifact:<target>",
      },
      { name: "profile", type: "string", description: "Role Profile name (e.g. worker, reviewer, researcher)" },
      { name: "suite", type: "string", description: "Suite name governing orchestration rules" },
      { name: "coordination", type: "string", description: "Coordination group ID joining multiple delegated nodes" },
      { name: "assignment", type: "string", description: "Optional parent Assignment ID" },
      {
        name: "model",
        type: "string",
        description: "Optional model ID override (inherits parent Agent's model on same executor when omitted)",
      },
      {
        name: "effort",
        type: "string",
        description: "Optional reasoning effort override (inherits parent Agent's effort when omitted)",
      },
      { name: "fast", type: "boolean", description: "Enable fast mode if supported by executor" },
      {
        name: "permission-mode",
        aliases: ["permission"],
        type: "string",
        description: "Permission mode: read-only | ask | auto | full (alias --permission, capped by parent)",
      },
      { name: "target-host", type: "string", description: "Optional peered remote Host ID for cross-Host delegation" },
      {
        name: "new-worktree",
        type: "string",
        description: "Create a new Git Worktree on this branch before launching the worker",
      },
      {
        name: "base-ref",
        aliases: ["from-ref"],
        type: "string",
        description: "Base Git ref when used with --new-worktree",
      },
      {
        name: "carry-changes",
        type: "string",
        description: "Carry dirty changes into --new-worktree: none | copy | move",
      },
      {
        name: "no-untracked",
        type: "boolean",
        description: "Exclude untracked files when carrying changes into --new-worktree",
      },
      { name: "no-bootstrap", type: "boolean", description: "Skip bootstrap when creating --new-worktree" },
      { name: "depends-on", type: "string[]", description: "Upstream Assignment ID(s) that must complete first" },
      { name: "gate", type: "string", description: "Launch gate: auto | human | coordinator" },
      { name: "from", type: "string", description: "Parent Agent ID (defaults to RAMULUS_AGENT_ID)" },
      { name: "text", aliases: ["prompt"], type: "string", description: "Delegated task objective" },
      { name: "text-file", type: "string", description: "Read objective text from file (or - for stdin)" },
      { name: "stdin", type: "boolean", description: "Read objective text from stdin" },
      { name: "input", type: "string", description: "Path to JSON ContextBundle file (or - for stdin)" },
    ],
    mutating: true,
    requiredCapabilities: ["agent.spawn"],
    handler: async ({ parsed, args, env }) => {
      const targetWorkspaceId = flagStr(parsed, "target-workspace", "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      const fromAgentId = flagStr(parsed, "from") ?? env.RAMULUS_AGENT_ID ?? null;
      const executor = flagStr(parsed, "executor");
      const context = buildContextBundle(parsed, args.join(" ").trim() || undefined, targetWorkspaceId);
      const title = flagStr(parsed, "title") ?? context.objective.slice(0, 80);
      if (!targetWorkspaceId || (!executor && !fromAgentId)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: !targetWorkspaceId
            ? "Provide --workspace <targetWs>"
            : "Provide --executor <exec> when delegating without a parent Agent (--from / RAMULUS_AGENT_ID)",
        });
      }
      const permRaw = flagStr(parsed, "permission-mode", "permission") ?? "auto";
      const parsedPerm = PermissionMode.safeParse(permRaw);
      if (!parsedPerm.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_permission_mode",
          message: `Invalid --permission-mode "${permRaw}". Expected ${PermissionMode.options.join(" | ")}.`,
        });
      }
      const permissionMode = parsedPerm.data;
      const gateRaw = flagStr(parsed, "gate") ?? "auto";
      if (gateRaw !== "auto" && gateRaw !== "human" && gateRaw !== "coordinator") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_gate",
          message: `Invalid --gate "${gateRaw}". Expected auto | human | coordinator.`,
        });
      }
      const gate = gateRaw;
      const newWtBranch = flagStr(parsed, "new-worktree");
      const carryRaw = flagStr(parsed, "carry-changes") ?? "none";
      if (carryRaw !== "none" && carryRaw !== "copy" && carryRaw !== "move") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_carry_changes",
          message: `Invalid --carry-changes "${carryRaw}". Expected none | copy | move.`,
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.delegate",
            {
              fromAgentId,
              coordinationId: flagStr(parsed, "coordination") ?? null,
              parentAssignmentId: flagStr(parsed, "assignment") ?? null,
              suite: flagStr(parsed, "suite") ?? null,
              targetHostId: flagStr(parsed, "target-host") ?? null,
              targetWorkspaceId,
              createWorktree: newWtBranch
                ? {
                    sourceWorkspaceId: targetWorkspaceId,
                    branch: newWtBranch,
                    createBranch: true,
                    baseRef: flagStr(parsed, "base-ref", "from-ref") ?? null,
                    carryChanges: carryRaw,
                    includeUntracked: !flagBool(parsed, "no-untracked"),
                    runBootstrap: !flagBool(parsed, "no-bootstrap"),
                  }
                : null,
              title,
              profile: flagStr(parsed, "profile") ?? null,
              ...(executor ? { executor } : {}),
              model: flagStr(parsed, "model") ?? null,
              effort: flagStr(parsed, "effort") ?? null,
              ...(flagBool(parsed, "fast") ? { fast: true } : {}),
              permissionMode,
              dependsOn: flagList(parsed, "depends-on"),
              gate,
              context,
              mentions: [],
            },
            flagStr(parsed, "command-id"),
          ),
          "agent delegate",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "report",
    summary: "Submit a structured AgentReport (automatically advances dependent DAG nodes)",
    usage:
      "ramulus agent report --status done|partial|blocked|failed --summary <text> [--agent <id>] [--assignment <id>]",
    mutating: true,
    requiredCapabilities: ["agent.communicate"],
    handler: async ({ parsed, args, env }) => {
      const fromJson = readJsonInput(parsed) as Record<string, unknown> | null;
      const agentId = (fromJson?.agentId as string | undefined) ?? flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID;
      const statusRaw = (fromJson?.status as string | undefined) ?? flagStr(parsed, "status") ?? "done";
      const summary = (fromJson?.summary as string | undefined) ?? flagStr(parsed, "summary") ?? args.join(" ").trim();
      if (!agentId || !summary) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent report --status done|partial|blocked|failed --summary <text>",
        });
      }
      const status = (["done", "partial", "blocked", "failed"].includes(statusRaw) ? statusRaw : "done") as
        | "done"
        | "partial"
        | "blocked"
        | "failed";
      const findings: ReportFinding[] = Array.isArray(fromJson?.findings)
        ? [...(fromJson.findings as ReportFinding[])]
        : [];
      for (const rawFinding of flagList(parsed, "finding-json")) {
        try {
          const parsedFinding = JSON.parse(rawFinding) as ReportFinding;
          if (parsedFinding && typeof parsedFinding === "object") findings.push(parsedFinding);
        } catch {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_finding_json",
            message: `Invalid --finding-json value: ${rawFinding}`,
          });
        }
      }
      const artifacts: ReportArtifact[] = Array.isArray(fromJson?.artifacts)
        ? [...(fromJson.artifacts as ReportArtifact[])]
        : [];
      for (const rawArtifact of flagList(parsed, "artifact")) {
        const trimmed = rawArtifact.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith("{")) {
          try {
            const parsedArt = JSON.parse(trimmed) as ReportArtifact;
            if (parsedArt && typeof parsedArt === "object") {
              artifacts.push(parsedArt);
              continue;
            }
          } catch {
            // Fall through to path-based artifact parsing
          }
        }
        const label = trimmed.split("/").pop() || trimmed;
        artifacts.push({ kind: "file", label: label.slice(0, 160), ref: trimmed.slice(0, 512) });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.report",
            {
              agentId,
              assignmentId: (fromJson?.assignmentId as string | undefined) ?? flagStr(parsed, "assignment") ?? null,
              status,
              summary,
              findings,
              artifacts,
              nextAction: (fromJson?.nextAction as string | undefined) ?? flagStr(parsed, "next-action") ?? null,
            },
            flagStr(parsed, "command-id"),
          ),
          "agent report",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "reports",
    summary: "Query structured AgentReports (supports --recursive and --coordination)",
    usage: "ramulus agent reports [agentId] [--recursive] [--coordination <id>] [--json]",
    flags: [
      { name: "agent", type: "string", description: "Filter by Agent ID" },
      { name: "coordination", type: "string", description: "Filter by coordination ID" },
      { name: "recursive", type: "boolean", description: "Include reports from descendant Agents" },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const agentId = args[0] ?? flagStr(parsed, "agent");
      const coordinationId = flagStr(parsed, "coordination");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const reports = await requireHostMethod(
          target.client,
          "listReports",
        )({
          ...(agentId ? { agentId } : {}),
          ...(coordinationId ? { coordinationId } : {}),
          recursive: flagBool(parsed, "recursive"),
        });
        return {
          data: reports,
          renderText: () =>
            reports.map((r) => `${r.id} [${r.status}] agent=${r.agentId} — ${r.summary}`).join("\n") || "No reports.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "ask",
    summary: "Ask a structured cross-Agent question",
    usage: "ramulus agent ask --to <targetAgentId> --question <text> [--option <opt>...]",
    flags: [
      {
        name: "from",
        aliases: ["agent"],
        type: "string",
        description: "Sender Agent ID (defaults to RAMULUS_AGENT_ID)",
      },
      { name: "to", type: "string", required: true, description: "Recipient Agent ID" },
      { name: "question", type: "string", required: true, description: "Question text" },
      { name: "option", type: "string[]", description: "Suggested answer option (repeatable)" },
      { name: "coordination", type: "string", description: "Optional coordination ID" },
      { name: "assignment", type: "string", description: "Optional assignment ID" },
      { name: "non-blocking", type: "boolean", description: "Mark question as non-blocking" },
    ],
    mutating: true,
    requiredCapabilities: ["agent.communicate"],
    handler: async ({ parsed, args, env }) => {
      const fromAgentId = flagStr(parsed, "from", "agent") ?? env.RAMULUS_AGENT_ID;
      const toAgentId = flagStr(parsed, "to");
      const question = flagStr(parsed, "question") ?? args.join(" ").trim();
      if (!fromAgentId || !toAgentId || !question) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent ask --to <targetAgentId> --question <text>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.ask",
            {
              fromAgentId,
              toAgentId,
              coordinationId: flagStr(parsed, "coordination") ?? null,
              assignmentId: flagStr(parsed, "assignment") ?? null,
              question,
              options: flagList(parsed, "option"),
              blocking: !flagBool(parsed, "non-blocking"),
            },
            flagStr(parsed, "command-id"),
          ),
          "agent ask",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "reply",
    summary: "Reply to an open CrossAgentQuestion",
    usage: "ramulus agent reply <questionId> <replyText> [--answer <text>]",
    flags: [
      { name: "id", type: "string", description: "Question ID (or pass as first positional arg)" },
      { name: "reply", type: "string", description: "Reply text (alias --answer)" },
    ],
    mutating: true,
    requiredCapabilities: ["agent.communicate"],
    handler: async ({ parsed, args, env }) => {
      const questionId = args[0] ?? flagStr(parsed, "id");
      const reply = flagStr(parsed, "reply", "answer") ?? args.slice(1).join(" ").trim();
      if (!questionId || !reply)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent reply <questionId> <replyText>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("agent.reply", { questionId, reply }, flagStr(parsed, "command-id")),
          "agent reply",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "questions",
    summary: "List CrossAgentQuestions (filter by --coordination, --agent, --status)",
    usage: "ramulus agent questions [--coordination <id>] [--agent <id>] [--status open|answered|all] [--json]",
    flags: [
      { name: "coordination", type: "string", description: "Filter by coordination ID" },
      { name: "agent", type: "string", description: "Filter by sender or recipient Agent ID" },
      { name: "status", type: "string", description: "Filter by status: open | answered | all (default all)" },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, env }) => {
      const coordinationId = flagStr(parsed, "coordination");
      const agentId = flagStr(parsed, "agent");
      const statusFilter = flagStr(parsed, "status") ?? "all";
      const target = await resolveSingleTarget(parsed, env);
      try {
        const all = await requireHostMethod(
          target.client,
          "listCrossQuestions",
        )({
          ...(coordinationId ? { coordinationId } : {}),
          ...(agentId ? { agentId } : {}),
        });
        const filtered = statusFilter === "all" ? all : all.filter((q) => q.status === statusFilter);
        return {
          data: filtered,
          renderText: () =>
            filtered
              .map(
                (q) =>
                  `${q.id} [${q.status}] ${q.fromAgent.agentId} -> ${q.toAgent.agentId}: ${q.question}${q.reply ? ` => ${q.reply}` : ""}`,
              )
              .join("\n") || "No cross-Agent questions.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "handoff",
    summary: "Hand off a compact reference-first summary to a target Workspace or Agent",
    usage:
      "ramulus agent handoff --workspace <wsId> --summary <text> [--files a,b] [--target <agentId>] [--executor <exec>] [--model <id>] [--effort <lvl>] [--profile <role>]",
    flags: [
      {
        name: "workspace",
        aliases: ["target-workspace"],
        type: "string",
        description: "Target Workspace ID (alias --target-workspace)",
      },
      { name: "summary", type: "string", description: "Reference-first handoff summary" },
      { name: "title", type: "string", description: "Optional title for the created handoff Agent" },
      {
        name: "files",
        aliases: ["file"],
        type: "string[]",
        description: "Relevant workspace-relative file paths (alias --file)",
      },
      { name: "target", type: "string", description: "Optional existing target Agent ID" },
      {
        name: "executor",
        type: "string",
        description: "Optional Executor ID override (inherits source Agent when omitted)",
      },
      {
        name: "model",
        type: "string",
        description: "Optional model ID override (inherits source Agent on same executor when omitted)",
      },
      {
        name: "effort",
        type: "string",
        description: "Optional reasoning effort override (inherits source Agent when omitted)",
      },
      { name: "fast", type: "boolean", description: "Enable fast mode if supported by executor" },
      {
        name: "permission-mode",
        aliases: ["permission"],
        type: "string",
        description: "Permission mode: read-only | ask | auto | full (alias --permission)",
      },
      { name: "profile", type: "string", description: "Optional Role Profile name" },
      { name: "include-context", type: "boolean", description: "Attach source Agent's CarriedContextBundle on turn 0" },
      { name: "preset", type: "string", description: "Carried context budget preset: compact | standard | full" },
      { name: "from", type: "string", description: "Source Agent ID (defaults to RAMULUS_AGENT_ID)" },
    ],
    mutating: true,
    requiredCapabilities: ["agent.spawn", "agent.communicate"],
    handler: async ({ parsed, args, env }) => {
      const targetWorkspaceId = flagStr(parsed, "target-workspace", "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      const summary = flagStr(parsed, "summary") ?? args.join(" ").trim();
      if (!targetWorkspaceId || !summary)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent handoff --workspace <wsId> --summary <text>",
        });
      const files = flagList(parsed, "file", "files")
        .flatMap((s) => s.split(","))
        .map((s) => s.trim())
        .filter(Boolean);
      const modelFlag = flagStr(parsed, "model");
      const effortFlag = flagStr(parsed, "effort");
      const permRaw = flagStr(parsed, "permission-mode", "permission");
      let permissionMode: PermissionMode | undefined;
      if (permRaw) {
        const parsedPerm = PermissionMode.safeParse(permRaw);
        if (!parsedPerm.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_permission_mode",
            message: `Invalid --permission-mode "${permRaw}". Expected ${PermissionMode.options.join(" | ")}.`,
          });
        }
        permissionMode = parsedPerm.data;
      }
      const presetRaw = flagStr(parsed, "preset");
      let contextPreset: ContextCarryPreset | undefined;
      if (presetRaw) {
        const parsedPreset = ContextCarryPreset.safeParse(presetRaw);
        if (!parsedPreset.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_preset",
            message: `Invalid --preset "${presetRaw}". Expected compact | standard | full.`,
          });
        }
        contextPreset = parsedPreset.data;
      }
      const titleFlag = flagStr(parsed, "title");
      const executorFlag = flagStr(parsed, "executor");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.handoff",
            {
              fromAgentId: flagStr(parsed, "from") ?? env.RAMULUS_AGENT_ID ?? null,
              targetWorkspaceId,
              targetAgentId: flagStr(parsed, "target") ?? null,
              ...(titleFlag ? { title: titleFlag } : {}),
              ...(executorFlag ? { executor: executorFlag } : {}),
              ...(modelFlag !== undefined ? { model: modelFlag } : {}),
              ...(effortFlag !== undefined ? { effort: effortFlag } : {}),
              ...(flagBool(parsed, "fast") ? { fast: true } : {}),
              ...(permissionMode !== undefined ? { permissionMode } : {}),
              profile: flagStr(parsed, "profile") ?? null,
              summary,
              files,
              ...(flagBool(parsed, "include-context") ? { includeContextBundle: true } : {}),
              ...(contextPreset ? { contextPreset } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "agent handoff",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "copy-context",
    summary: "Export a structured CarriedContextBundle Markdown snapshot for an Agent",
    usage:
      "ramulus agent copy-context <agentId> [--up-to-turn <turnId>] [--preset compact|standard|full] [--executor <id>] [--model <m>] [--json]",
    flags: [
      { name: "agent", type: "string", description: "Source Agent ID (defaults to RAMULUS_AGENT_ID)" },
      { name: "up-to-turn", type: "string", description: "Optional Turn ID cutoff (inclusive)" },
      { name: "preset", type: "string", description: "Context detail preset: compact | standard | full" },
      { name: "executor", type: "string", description: "Optional target Executor ID for budget sizing" },
      { name: "model", type: "string", description: "Optional target model ID for budget sizing" },
    ],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, args, env }) => {
      const agentId = args[0] ?? flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID;
      if (!agentId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent copy-context <agentId>",
        });
      }
      const upToTurnId = flagStr(parsed, "up-to-turn");
      const presetRaw = flagStr(parsed, "preset");
      let preset: ContextCarryPreset | undefined;
      if (presetRaw !== undefined) {
        const parsedPreset = ContextCarryPreset.safeParse(presetRaw);
        if (!parsedPreset.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_preset",
            message: `--preset must be "compact", "standard", or "full" (got "${presetRaw}")`,
          });
        }
        preset = parsedPreset.data;
      }
      const targetExecutor = flagStr(parsed, "executor");
      const targetModel = flagStr(parsed, "model");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const bundle = await requireHostMethod(target.client, "readAgentContextBundle")(agentId, {
          ...(upToTurnId !== undefined ? { upToTurnId } : {}),
          ...(preset !== undefined ? { preset } : {}),
          ...(targetExecutor !== undefined ? { targetExecutor } : {}),
          ...(targetModel !== undefined ? { targetModel } : {}),
        });
        return {
          data: bundle,
          renderText: () => bundle.markdown,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "fork",
    summary: "Fork a sibling Agent (supports native fork, turn-level fork, or context-carried fork)",
    usage:
      "ramulus agent fork <agentId> [--workspace <targetWsId>] [--title <title>] [--turn <turnId>] [--mode auto|native|context_carry] [--preset compact|standard|full] [--executor <id>] [--model <m>]",
    flags: [
      { name: "agent", type: "string", description: "Source Agent ID (defaults to RAMULUS_AGENT_ID)" },
      {
        name: "workspace",
        aliases: ["target-workspace"],
        type: "string",
        description: "Optional target Workspace / sibling Worktree ID for cross-worktree fork",
      },
      { name: "title", type: "string", description: "Optional title for the forked Agent" },
      { name: "turn", type: "string", description: "Optional source Turn ID to fork from" },
      { name: "mode", type: "string", description: "Fork mode: auto | native | context_carry" },
      { name: "preset", type: "string", description: "Context carry preset: compact | standard | full" },
      { name: "executor", type: "string", description: "Optional target Executor ID for the forked Agent" },
      { name: "model", type: "string", description: "Optional target model ID for the forked Agent" },
    ],
    mutating: true,
    requiredCapabilities: ["agent.spawn"],
    handler: async ({ parsed, args, env }) => {
      const agentId = args[0] ?? flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID;
      if (!agentId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent fork <agentId>",
        });
      const fromTurnId = flagStr(parsed, "turn");
      const modeRaw = flagStr(parsed, "mode");
      let mode: "auto" | "native" | "context_carry" | undefined;
      if (modeRaw !== undefined) {
        if (modeRaw !== "auto" && modeRaw !== "native" && modeRaw !== "context_carry") {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_mode",
            message: `--mode must be "auto", "native", or "context_carry" (got "${modeRaw}")`,
          });
        }
        mode = modeRaw;
      }
      const presetRaw = flagStr(parsed, "preset");
      let contextPreset: ContextCarryPreset | undefined;
      if (presetRaw !== undefined) {
        const parsedPreset = ContextCarryPreset.safeParse(presetRaw);
        if (!parsedPreset.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_preset",
            message: `--preset must be "compact", "standard", or "full" (got "${presetRaw}")`,
          });
        }
        contextPreset = parsedPreset.data;
      }
      const targetExecutor = flagStr(parsed, "executor");
      const targetModel = flagStr(parsed, "model");
      const targetWorkspaceId = flagStr(parsed, "workspace", "target-workspace");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.fork",
            {
              agentId,
              ...(targetWorkspaceId ? { targetWorkspaceId } : {}),
              title: flagStr(parsed, "title") ?? null,
              ...(fromTurnId !== undefined ? { fromTurnId } : {}),
              ...(mode !== undefined ? { mode } : {}),
              ...(contextPreset !== undefined ? { contextPreset } : {}),
              ...(targetExecutor !== undefined ? { targetExecutor } : {}),
              ...(targetModel !== undefined ? { targetModel } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "agent fork",
        );
        return { data: receipt.result, receipt, quietValue: receipt.result?.agentId ?? null };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "switch",
    summary:
      "Switch an Agent's executor in place (staging carried context or delta resume for the next turn, or reverting a pending switch)",
    usage:
      "ramulus agent switch <agentId> [--executor <id>] [--model <m>] [--effort <e>] [--fast] [--permission ask|auto|full] [--preset compact|standard|full] [--no-context] [--revert] [--host <id>] [--command-id <id>] [--json]",
    flags: [
      { name: "executor", type: "string", description: "Target executor ID (e.g. codex, claude, gemini, ramulus)" },
      { name: "model", type: "string", description: "Optional target model ID" },
      { name: "effort", type: "string", description: "Optional target effort level" },
      { name: "fast", type: "boolean", description: "Enable fast tier when supported by the target model" },
      { name: "permission", type: "string", description: "Permission mode: ask | auto | full" },
      { name: "preset", type: "string", description: "Carried context budget preset: compact | standard | full" },
      {
        name: "no-context",
        type: "boolean",
        description: "Start fresh on the target executor without carrying context",
      },
      {
        name: "revert",
        type: "boolean",
        description: "Revert an uncommitted pending executor switch back to the prior Agent",
      },
      { name: "host", type: "string", description: "Target Host ID" },
      { name: "command-id", type: "string", description: "Explicit idempotency command ID" },
    ],
    examples: [
      "ramulus agent switch a-123 --executor codex --json",
      "ramulus agent switch a-123 --executor claude --preset full --json",
      "ramulus agent switch a-123 --executor gemini --no-context --json",
      "ramulus agent switch a-123 --revert --json",
    ],
    mutating: true,
    async handler({ parsed, args, env }) {
      const agentId = args[0] ?? flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID;
      if (!agentId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_agent",
          message: "Provide <agentId>",
        });
      }
      const revert = flagBool(parsed, "revert");
      const executor = flagStr(parsed, "executor");
      if (!revert && !executor) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_executor",
          message: "Provide --executor <id> or --revert",
        });
      }
      const permRaw = flagStr(parsed, "permission");
      let permissionMode: PermissionMode | undefined;
      if (permRaw !== undefined) {
        const parsedPerm = PermissionMode.safeParse(permRaw);
        if (!parsedPerm.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_permission",
            message: `--permission must be "read-only", "ask", "auto", or "full" (got "${permRaw}")`,
          });
        }
        permissionMode = parsedPerm.data;
      }
      const presetRaw = flagStr(parsed, "preset");
      let contextPreset: ContextCarryPreset | undefined;
      if (presetRaw !== undefined) {
        const parsedPreset = ContextCarryPreset.safeParse(presetRaw);
        if (!parsedPreset.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_preset",
            message: `--preset must be "compact", "standard", or "full" (got "${presetRaw}")`,
          });
        }
        contextPreset = parsedPreset.data;
      }
      const model = flagStr(parsed, "model");
      const effort = flagStr(parsed, "effort");
      const fast = parsed.flags.has("fast") ? flagBool(parsed, "fast") : undefined;
      const skipContext = parsed.flags.has("no-context") ? flagBool(parsed, "no-context") : undefined;
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.switchExecutor",
            {
              agentId,
              ...(executor !== undefined ? { executor } : {}),
              ...(model !== undefined ? { model } : {}),
              ...(effort !== undefined ? { effort } : {}),
              ...(fast !== undefined ? { fast } : {}),
              ...(permissionMode !== undefined ? { permissionMode } : {}),
              ...(contextPreset !== undefined ? { contextPreset } : {}),
              ...(skipContext !== undefined ? { skipContext } : {}),
              ...(revert ? { revert: true } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "agent switch",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "search",
    summary: "Search Agents across Workspaces by title, branch, objective, report summary, or message content",
    usage:
      "ramulus agent search <query> [--workspace <wsId>] [--project <id>] [--state <s>] [--executor <id>] [--archived] [--messages|--content] [--file <path>] [--after <t>] [--before <t>] [--limit 30] [--json]",
    flags: [
      {
        name: "q",
        aliases: ["query"],
        type: "string",
        description: "Search query text (alternative to positional <query>, alias --query)",
      },
      { name: "workspace", type: "string", description: "Filter by Workspace ID" },
      { name: "project", type: "string", description: "Filter by Project ID" },
      { name: "state", type: "string", description: "Filter by Agent state" },
      { name: "attention", type: "string", description: "Filter by Attention kind" },
      { name: "executor", type: "string", description: "Filter by Executor ID" },
      { name: "archived", type: "boolean", description: "Include archived Agents in results" },
      { name: "messages", type: "boolean", description: "Search full conversation message content (alias --content)" },
      {
        name: "content",
        type: "boolean",
        description: "Alias for --messages (search full conversation message content)",
      },
      { name: "file", type: "string[]", description: "Filter by mentioned or modified file path (repeatable)" },
      { name: "after", type: "string", description: "Only include sessions after time (e.g. 7d, 2026-11-01)" },
      { name: "before", type: "string", description: "Only include sessions before time (e.g. 2026-12-01)" },
      { name: "limit", type: "integer", description: "Maximum number of hits (default 30)" },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const contentRaw = flagStr(parsed, "content");
      const contentSwallowed =
        contentRaw !== undefined && !["true", "false", "1", "0"].includes(contentRaw.toLowerCase())
          ? contentRaw
          : undefined;
      const baseQ = [flagStr(parsed, "q", "query")?.trim(), contentSwallowed, args.join(" ").trim()]
        .filter(Boolean)
        .join(" ")
        .trim();
      const qualifiers: string[] = [];
      for (const filePath of flagList(parsed, "file")) {
        const trimmed = filePath.trim();
        if (trimmed) qualifiers.push(formatSearchQualifier("file", trimmed));
      }
      const afterVal = flagStr(parsed, "after")?.trim();
      if (afterVal) qualifiers.push(formatSearchQualifier("after", afterVal));
      const beforeVal = flagStr(parsed, "before")?.trim();
      if (beforeVal) qualifiers.push(formatSearchQualifier("before", beforeVal));
      const q = [baseQ, ...qualifiers].filter(Boolean).join(" ").trim();

      const includeArchived = flagBool(parsed, "archived");
      const includeMessages = flagBool(parsed, "messages") || flagBool(parsed, "content");

      const target = await resolveSingleTarget(parsed, env);
      try {
        const ws = flagStr(parsed, "workspace");
        const proj = flagStr(parsed, "project");
        const state = flagStr(parsed, "state");
        const attention = flagStr(parsed, "attention");
        const executor = flagStr(parsed, "executor");
        const limit = flagInt(parsed, "limit");
        const hits = await requireHostMethod(target.client, "searchAgents")(q, {
          ...(ws ? { workspaceId: ws } : {}),
          ...(proj ? { projectId: proj } : {}),
          ...(state ? { state } : {}),
          ...(attention ? { attention } : {}),
          ...(executor ? { executor } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(includeArchived ? { includeArchived: true } : {}),
          ...(includeMessages ? { includeMessages: true } : {}),
        });
        return {
          data: hits,
          renderText: () =>
            hits
              .map((h) => {
                const archivedTag = h.archived ? " [archived]" : "";
                const turnTag = h.matchedTurnIndex != null ? ` #T${h.matchedTurnIndex}` : "";
                const header = `${h.agentId} [${h.state}]${archivedTag} (${h.workspaceName}) ${h.title} — ${h.matchedIn.join(",")}${turnTag}`;
                const excerpt = h.excerpt?.replace(/\s+/g, " ").trim();
                return excerpt && excerpt !== h.title ? `${header}\n  ${excerpt}` : header;
              })
              .join("\n") || "No matches.",
        };
      } finally {
        target.close();
      }
    },
  });

  // ── assignment ──
  registry.register({
    family: "assignment",
    subcommand: "list",
    summary: "List delegation Assignments (supports --coordination, --status)",
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, env }) => {
      const cord = flagStr(parsed, "coordination");
      const status = flagStr(parsed, "status");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const rows = (snap.assignments ?? []).filter(
          (a) => (!cord || a.coordinationId === cord) && (!status || a.status === status),
        );
        return {
          data: rows,
          renderText: () =>
            rows
              .map((a) => `${a.id.padEnd(18)} ${a.status.padEnd(13)} ${a.scope.padEnd(17)} d=${a.depth} ${a.title}`)
              .join("\n") || "No assignments.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "assignment",
    subcommand: "apply",
    summary: "Atomically validate and launch a task DAG from JSON (`--input dag.json` or `-`)",
    usage: "ramulus assignment apply --input <dag.json|-> [--json]",
    mutating: true,
    requiredCapabilities: ["agent.spawn"],
    inputSchema: z.object({
      coordinationId: z.string().nullable().optional(),
      suite: z.string().nullable().optional(),
      nodes: z.array(z.record(z.string(), z.unknown())).min(1),
    }),
    handler: async ({ parsed, env }) => {
      const payload = readJsonInput(parsed) as Record<string, unknown> | null;
      if (!payload || !Array.isArray(payload.nodes)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_input",
          message: "Provide --input <dag.json|-> with a `nodes` array",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "assignment.apply",
            {
              fromAgentId: (payload.fromAgentId as string | undefined) ?? env.RAMULUS_AGENT_ID ?? null,
              coordinationId: (payload.coordinationId as string | undefined) ?? flagStr(parsed, "coordination") ?? null,
              suite: (payload.suite as string | undefined) ?? flagStr(parsed, "suite") ?? null,
              nodes: payload.nodes as Parameters<typeof target.client.command<"assignment.apply">>[1]["nodes"],
            },
            flagStr(parsed, "command-id"),
          ),
          "assignment apply",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "assignment",
    subcommand: "approve",
    summary: "Approve a pending_gate Assignment and launch it",
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const assignmentId = args[0] ?? flagStr(parsed, "assignment", "id");
      if (!assignmentId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus assignment approve <assignmentId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("assignment.approve", { assignmentId }, flagStr(parsed, "command-id")),
          "assignment approve",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "assignment",
    subcommand: "cancel",
    summary: "Cancel an Assignment (supports --cascade for downstream & descendants)",
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const assignmentId = args[0] ?? flagStr(parsed, "assignment", "id");
      if (!assignmentId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus assignment cancel <assignmentId> [--cascade]",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "assignment.cancel",
            { assignmentId, cascade: flagBool(parsed, "cascade") },
            flagStr(parsed, "command-id"),
          ),
          "assignment cancel",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "assignment",
    subcommand: "reconcile",
    summary: "Reconcile an unknown local or cross-Host Assignment via original receipt lookup",
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const assignmentId = args[0] ?? flagStr(parsed, "assignment", "id");
      if (!assignmentId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus assignment reconcile <assignmentId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("assignment.reconcile", { assignmentId }, flagStr(parsed, "command-id")),
          "assignment reconcile",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "assignment",
    subcommand: "retry",
    summary: "Retry a failed, cancelled, unknown, partial, or blocked local Assignment in place",
    mutating: true,
    requiredCapabilities: ["agent.spawn"],
    handler: async ({ parsed, args, env }) => {
      const assignmentId = args[0] ?? flagStr(parsed, "assignment", "id");
      if (!assignmentId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus assignment retry <assignmentId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("assignment.retry", { assignmentId }, flagStr(parsed, "command-id")),
          "assignment retry",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  // ── graph ──
  registry.register({
    family: "graph",
    subcommand: "tree",
    summary: "Query the recursive Agent & Assignment tree (supports --root, --depth)",
    usage: "ramulus graph tree [rootAgentId] [--depth 4] [--archived] [--json]",
    flags: [
      { name: "root", type: "string", description: "Optional root Agent ID" },
      { name: "depth", type: "integer", description: "Maximum tree traversal depth" },
      { name: "archived", type: "boolean", description: "Include archived Agents" },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const root = args[0] ?? flagStr(parsed, "root");
      const depth = flagInt(parsed, "depth");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const tree = await requireHostMethod(
          target.client,
          "graphTree",
        )({
          ...(root ? { root } : {}),
          ...(depth !== undefined ? { depth } : {}),
          includeArchived: flagBool(parsed, "archived"),
        });
        const render = (node: typeof tree, indent = 0): string[] => [
          `${"  ".repeat(indent)}${node.id}  ${node.title} [${node.state}${node.profile ? ` · ${node.profile}` : ""}${node.branch ? ` · ⎇ ${node.branch}` : ""}]`,
          ...node.children.flatMap((c) => render(c, indent + 1)),
        ];
        return { data: tree, renderText: () => render(tree).join("\n") };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "graph",
    subcommand: "dag",
    summary: "Query a coordination DAG with critical path, blockers, and Suite acceptance gates",
    usage: "ramulus graph dag <coordinationId> [--json]",
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const cordId = args[0] ?? flagStr(parsed, "coordination");
      if (!cordId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus graph dag <coordinationId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const dag = await requireHostMethod(target.client, "graphDag")(cordId);
        return {
          data: dag,
          renderText: () =>
            [
              `DAG ${dag.coordinationId} (suite=${dag.suiteName ?? "none"}) · total=${dag.summary.total} running=${dag.summary.running} completed=${dag.summary.completed} blocked=${dag.summary.blocked}`,
              `Critical path: ${dag.criticalPathIds.join(" -> ") || "—"}`,
              ...dag.nodes.map((n) => `  ${n.id} [${n.state}] (${n.profile ?? n.executor}) ${n.title}`),
            ].join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "graph",
    subcommand: "lineage",
    summary: "Query ancestors, siblings, descendants, assignment, and open questions for one Agent",
    usage: "ramulus graph lineage [agentId] [--json]",
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const id = args[0] ?? flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID;
      if (!id)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus graph lineage <agentId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const lineage = await requireHostMethod(target.client, "graphLineage")(id);
        return {
          data: lineage,
          renderText: () =>
            `Self: ${lineage.self.id} (${lineage.self.title})\nAncestors: ${lineage.ancestors.map((a) => a.id).join(" -> ") || "root"}\nSiblings: ${lineage.siblings.length} · Descendants: ${lineage.descendants.length} · Open questions: ${lineage.openQuestions.length}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "graph",
    subcommand: "impact",
    summary: "Compute pre-archive / pre-remove impact for an Agent or Workspace",
    usage: "ramulus graph impact [--kind agent|workspace] [--workspace <wsId> | --agent <agentId> | <id>] [--json]",
    flags: [
      {
        name: "kind",
        type: "string",
        description: "Target kind: agent | workspace (auto-inferred from --workspace or w-* prefix)",
      },
      { name: "workspace", type: "string", description: "Workspace ID to analyze (implies --kind workspace)" },
      { name: "agent", aliases: ["id"], type: "string", description: "Agent ID to analyze (implies --kind agent)" },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const explicitKind = flagStr(parsed, "kind");
      const wsFlag = flagStr(parsed, "workspace");
      const agentFlag = flagStr(parsed, "agent");
      if (explicitKind && explicitKind !== "agent" && explicitKind !== "workspace") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_kind",
          message: `--kind must be "agent" or "workspace" (got "${explicitKind}")`,
        });
      }
      if (wsFlag && explicitKind === "agent") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "conflicting_flags",
          message: "Cannot combine --workspace with --kind agent",
        });
      }
      const id = wsFlag ?? agentFlag ?? args[0] ?? flagStr(parsed, "id");
      if (!id)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus graph impact [--kind agent|workspace] <id>",
        });
      const kind: "agent" | "workspace" =
        explicitKind === "workspace" || explicitKind === "agent"
          ? explicitKind
          : wsFlag || id.startsWith("w-")
            ? "workspace"
            : "agent";
      const target = await resolveSingleTarget(parsed, env);
      try {
        const impact = await requireHostMethod(target.client, "graphImpact")(kind, id);
        return {
          data: impact,
          renderText: () =>
            `Impact (${impact.targetKind} ${impact.targetId}): safeToArchive=${impact.safeToArchive} activeAgents=${impact.activeAgents.length} activeAssignments=${impact.activeAssignments.length} openAttention=${impact.openAttentionCount}`,
        };
      } finally {
        target.close();
      }
    },
  });
}
