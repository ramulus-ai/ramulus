// Host-managed Terminal CLI commands (named/reusable PTYs, signals, keys, cursor reads, SSE wait).
import { setTimeout as delay } from "node:timers/promises";
import {
  inspectTerminalActivityHooks,
  installTerminalActivityHooks,
  type TerminalActivityHookAgent,
  uninstallTerminalActivityHooks,
} from "@ramulus/host-service/terminal-hooks";
import { flagBool, flagInt, flagStr, parseDurationMs, readPayloadText } from "../framework/args.ts";
import { resolveSingleTarget } from "../framework/client.ts";
import { CliError, EXIT_CONFLICT, EXIT_ERROR, EXIT_USAGE } from "../framework/envelope.ts";
import { listing, preview } from "../framework/output.ts";
import type { CommandRegistry } from "../framework/registry.ts";

const SPECIAL_KEY_MAP: Record<string, string> = {
  "ctrl-c": "\x03",
  "ctrl-d": "\x04",
  "ctrl-z": "\x1a",
  "ctrl-l": "\x0c",
  enter: "\r",
  return: "\r",
  tab: "\t",
  esc: "\x1b",
  escape: "\x1b",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  backspace: "\x7f",
};

const VALID_SIGNALS = new Set(["SIGINT", "SIGTERM", "SIGKILL"]);
const WAIT_WINDOW_MAX_CHARS = 64 * 1024;
const WAIT_RETRY_MS = 50;
const ANSI_STRIP_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape sequences for terminal wait matching
  /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

function stripAnsiForMatch(text: string): string {
  return text.replace(ANSI_STRIP_RE, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

// Preserve the existing 64 Ki character window and line context. A plain
// literal can only become a match in the new chunk or across its left edge.
// Accumulate small blocks so a miss never flattens the entire recent output.
function waitMatcher(pattern: string, regex: RegExp) {
  let window = "";
  if (pattern.length > 1024 || /[.*+?^${}()|[\]\\]/.test(pattern)) {
    return (chunk: string) => {
      window = (window + chunk).slice(-WAIT_WINDOW_MAX_CHARS);
      return regex.test(window) ? window : null;
    };
  }
  const blocks: string[] = [];
  let length = 0;
  let overlap = "";
  return (chunk: string) => {
    if (!chunk) return null;
    const next = chunk.slice(-WAIT_WINDOW_MAX_CHARS);
    const last = blocks.at(-1);
    if (last && last.length + next.length <= 1024) blocks[blocks.length - 1] = last + next;
    else blocks.push(next);
    length += next.length;
    while (blocks[0] && length - blocks[0].length >= WAIT_WINDOW_MAX_CHARS) {
      length -= blocks[0].length;
      blocks.shift();
    }
    const edge = (overlap + next).slice(-WAIT_WINDOW_MAX_CHARS);
    if (edge.includes(pattern)) return blocks.join("").slice(-WAIT_WINDOW_MAX_CHARS);
    if (pattern.length > 1) overlap = edge.slice(1 - pattern.length);
    return null;
  };
}

function formatTerminalRow(t: {
  id: string;
  workspaceId: string;
  title: string;
  customTitle?: string | null | undefined;
  oscTitle?: string | null | undefined;
  name?: string | null | undefined;
  running: boolean;
  exitCode: number | null;
  ownerKind?: string | undefined;
}): string {
  const label = t.customTitle || t.oscTitle || t.title;
  const nameTag = t.name ? ` [${t.name}]` : "";
  const ownerTag = t.ownerKind && t.ownerKind !== "user" ? ` (${t.ownerKind})` : "";
  return `${t.id}  ${t.running ? "running" : `exit=${t.exitCode}`}  ${label}${nameTag}${ownerTag}`;
}

export function registerTerminalCommands(registry: CommandRegistry): void {
  // ── terminal list ──
  registry.register({
    family: "terminal",
    subcommand: "list",
    view: "list",
    summary: "List Host-managed Terminals in a Workspace (or across all visible Workspaces with --all)",
    usage: "ramulus terminal list [workspaceId] [--all] [--running] [--json]",
    flags: [
      { name: "workspace", type: "string", description: "Workspace ID (defaults to RAMULUS_WORKSPACE_ID)" },
      { name: "all", type: "boolean", description: "List terminals across all visible Workspaces on this Host" },
      { name: "running", type: "boolean", description: "Only return currently running terminals" },
    ],
    requiredCapabilities: ["terminal.observe"],
    handler: async ({ parsed, args, env }) => {
      const all = flagBool(parsed, "all");
      const runningOnly = flagBool(parsed, "running");
      const wsId = args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      if (!all && !wsId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide <workspaceId> or pass --all",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        let terms = all
          ? target.client.listAllTerminals
            ? await target.client.listAllTerminals({ running: runningOnly })
            : ((await target.client.snapshot()).terminals ?? [])
          : wsId && target.client.listTerminals
            ? await target.client.listTerminals(wsId)
            : [];
        if (runningOnly) terms = terms.filter((t) => t.running);
        return {
          ...listing(terms, parsed, env, all ? target.label : (wsId ?? target.label), (t) => ({
            id: t.id,
            workspaceId: t.workspaceId,
            name: t.name,
            status: t.running ? "running" : "stopped",
            title: preview(t.customTitle || t.title),
          })),
          renderText: (data) => (data as typeof terms).map(formatTerminalRow).join("\n") || "No open terminals.",
        };
      } finally {
        target.close();
      }
    },
  });

  // ── terminal open ──
  registry.register({
    family: "terminal",
    subcommand: "open",
    summary: "Open (or reuse by --name --reuse) a Host-managed Terminal in a Workspace",
    usage:
      "ramulus terminal open [workspaceId] [--name <slug>] [--reuse] [--title <label>] [--cwd <dir>] [--cmd <command>] [--lifecycle task|workspace] [--cols 120] [--rows 32] [--json]",
    flags: [
      { name: "workspace", type: "string", description: "Workspace ID (defaults to RAMULUS_WORKSPACE_ID)" },
      { name: "name", type: "string", description: "Stable logical name (e.g. dev-server, test-runner)" },
      { name: "reuse", type: "boolean", description: "Reuse an existing running terminal with the same --name" },
      { name: "title", type: "string", description: "Display title shown in Workbench sidebar and tabs" },
      { name: "cwd", type: "string", description: "Subdirectory relative to workspace root" },
      { name: "cmd", aliases: ["command"], type: "string", description: "Initial command to execute immediately" },
      { name: "lifecycle", type: "string", description: "task (auto-reaped on Agent archive) | workspace" },
      { name: "cols", type: "integer", description: "Terminal width in columns (default 120)" },
      { name: "rows", type: "integer", description: "Terminal height in rows (default 32)" },
    ],
    mutating: true,
    requiredCapabilities: ["terminal.use"],
    handler: async ({ parsed, args, env }) => {
      const wsId = args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      if (!wsId) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide <workspaceId>" });
      }
      const cols = flagInt(parsed, "cols") ?? 120;
      const rows = flagInt(parsed, "rows") ?? 32;
      const name = flagStr(parsed, "name");
      const title = flagStr(parsed, "title");
      const cwd = flagStr(parsed, "cwd");
      const command = flagStr(parsed, "cmd", "command");
      const lifecycleRaw = flagStr(parsed, "lifecycle");
      const lifecycle = lifecycleRaw === "task" || lifecycleRaw === "workspace" ? lifecycleRaw : undefined;
      if (lifecycleRaw && !lifecycle) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--lifecycle must be 'task' or 'workspace'",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const info = await target.client.createTerminal(wsId, {
          cols,
          rows,
          ...(name !== undefined ? { name } : {}),
          ...(title !== undefined ? { customTitle: title } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(command !== undefined ? { command } : {}),
          ...(lifecycle ? { lifecycle } : {}),
          ...(flagBool(parsed, "reuse") ? { reuse: true } : {}),
        });
        return { data: info, renderText: () => formatTerminalRow(info) };
      } finally {
        target.close();
      }
    },
  });

  // ── terminal send ──
  registry.register({
    family: "terminal",
    subcommand: "send",
    summary: "Write text, special key (--key), stdin (--stdin), or OS signal (--signal) to a Terminal",
    usage:
      "ramulus terminal send <termId> [--text <input>] [--literal] [--stdin] [--enter] [--key ctrl-c|ctrl-d|enter|...] [--signal SIGINT|SIGTERM|SIGKILL] [input...]",
    flags: [
      { name: "id", type: "string", description: "Terminal ID (or pass as first positional argument)" },
      { name: "text", type: "string", description: "Text to write (interprets \\n/\\r unless --literal is set)" },
      { name: "literal", type: "boolean", description: "Send --text literally without unescaping \\n or \\r" },
      { name: "stdin", type: "boolean", description: "Read input bytes from stdin" },
      { name: "enter", type: "boolean", description: "Append a carriage return (\\r) after the text" },
      {
        name: "key",
        type: "string",
        description:
          "Send a control/navigation key: ctrl-c, ctrl-d, ctrl-z, ctrl-l, enter, tab, esc, up, down, left, right",
      },
      { name: "signal", type: "string", description: "Send OS signal to PTY: SIGINT, SIGTERM, or SIGKILL" },
    ],
    mutating: true,
    requiredCapabilities: ["terminal.use"],
    handler: async ({ parsed, args, env }) => {
      const id = args[0] ?? flagStr(parsed, "id");
      if (!id) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus terminal send <termId> [--text <input> | --key <k> | --signal <sig>] [--enter]",
        });
      }
      const sigRaw = flagStr(parsed, "signal")?.toUpperCase();
      if (sigRaw) {
        if (!VALID_SIGNALS.has(sigRaw)) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_signal",
            message: "--signal must be SIGINT, SIGTERM, or SIGKILL",
          });
        }
        const target = await resolveSingleTarget(parsed, env);
        try {
          if (target.client.signalTerminal) {
            await target.client.signalTerminal(id, sigRaw as "SIGINT" | "SIGTERM" | "SIGKILL");
          } else if (sigRaw === "SIGINT") {
            await target.client.terminalInput(id, "\x03");
          } else {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Sending OS signals is not supported by this Host",
            });
          }
          return { data: { terminalId: id, signal: sigRaw }, renderText: () => `Sent ${sigRaw} to ${id}` };
        } finally {
          target.close();
        }
      }

      const keyRaw = flagStr(parsed, "key")?.toLowerCase();
      let payload = "";
      if (keyRaw) {
        const mapped = SPECIAL_KEY_MAP[keyRaw];
        if (!mapped) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_key",
            message: `Unknown --key "${keyRaw}". Allowed: ${Object.keys(SPECIAL_KEY_MAP).join(", ")}`,
          });
        }
        payload += mapped;
      }
      const fromStdin = flagBool(parsed, "stdin");
      const raw = fromStdin ? await readPayloadText("-") : (flagStr(parsed, "text") ?? args.slice(1).join(" "));
      const literal = flagBool(parsed, "literal");
      const enter = flagBool(parsed, "enter");
      if (raw) {
        payload += literal ? raw : raw.replaceAll("\\n", "\n").replaceAll("\\r", "\r");
      }
      if (enter) payload += "\r";
      if (!payload) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide --text, --stdin, --key, --signal, or --enter",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        await target.client.terminalInput(id, payload);
        return {
          data: { terminalId: id, bytes: payload.length },
          renderText: () => `Sent ${payload.length} chars to ${id}`,
        };
      } finally {
        target.close();
      }
    },
  });

  // ── terminal read ──
  registry.register({
    family: "terminal",
    subcommand: "read",
    summary: "Read buffered Terminal scrollback (supports --tail-lines, --since cursor, and --strip-ansi)",
    usage: "ramulus terminal read <termId> [--tail-lines <n>] [--since <cursor>] [--strip-ansi] [--json]",
    flags: [
      { name: "id", type: "string", description: "Terminal ID" },
      {
        name: "tail-lines",
        aliases: ["tail"],
        type: "integer",
        description: "Return only the last N lines of scrollback",
      },
      { name: "since", type: "integer", description: "Only return output emitted after monotonic byte cursor" },
      { name: "strip-ansi", type: "boolean", description: "Strip ANSI escape sequences and carriage returns" },
    ],
    requiredCapabilities: ["terminal.observe"],
    handler: async ({ parsed, args, env }) => {
      const id = args[0] ?? flagStr(parsed, "id");
      if (!id) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus terminal read <termId> [--tail-lines <n>] [--since <cursor>] [--strip-ansi]",
        });
      }
      const tailLines = flagInt(parsed, "tail-lines") ?? flagInt(parsed, "tail");
      const since = flagInt(parsed, "since");
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.terminalBuffer) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Reading terminal buffer is not supported by this Host",
          });
        }
        const buf = await target.client.terminalBuffer(id, {
          ...(tailLines !== undefined ? { tailLines } : {}),
          ...(since !== undefined ? { since } : {}),
          stripAnsi: flagBool(parsed, "strip-ansi"),
        });
        return { data: buf, renderText: () => buf.text };
      } finally {
        target.close();
      }
    },
  });

  // ── terminal wait ──
  registry.register({
    family: "terminal",
    subcommand: "wait",
    summary: "Wait via Terminal SSE until output matches --pattern or terminal exits (--exit)",
    usage:
      "ramulus terminal wait <termId> [--pattern <regex>] [--exit] [--from-end] [--since <cursor>] [--strip-ansi] [--timeout 120s] [--json]",
    flags: [
      { name: "id", type: "string", description: "Terminal ID" },
      { name: "pattern", type: "string", description: "Regular expression to match against output" },
      { name: "exit", type: "boolean", description: "Wait until the terminal process exits" },
      { name: "from-end", type: "boolean", description: "Ignore prior scrollback and match only new output" },
      { name: "since", type: "integer", description: "Start waiting from a specific monotonic byte cursor" },
      {
        name: "strip-ansi",
        type: "boolean",
        description: "Strip ANSI escape codes before regex matching (default true)",
      },
      { name: "timeout", type: "string", description: "Maximum wait duration (e.g. 30s, 2m; default 120s)" },
    ],
    requiredCapabilities: ["terminal.observe"],
    handler: async ({ parsed, args, env }) => {
      const id = args[0] ?? flagStr(parsed, "id");
      const patternRaw = flagStr(parsed, "pattern");
      const waitExit = flagBool(parsed, "exit") || !patternRaw;
      if (!id) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus terminal wait <termId> [--pattern <regex>] [--exit] [--from-end]",
        });
      }
      let regex: RegExp | null = null;
      if (patternRaw) {
        try {
          regex = new RegExp(patternRaw);
        } catch (err) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_pattern",
            message: `Invalid --pattern regex: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
      const timeoutMs = parseDurationMs(flagStr(parsed, "timeout"), 120_000);
      const fromEnd = flagBool(parsed, "from-end");
      const explicitSince = flagInt(parsed, "since");
      const stripAnsi = parsed.flags.has("strip-ansi") ? flagBool(parsed, "strip-ansi") : true;
      const target = await resolveSingleTarget(parsed, env);
      const controller = new AbortController();
      const { signal } = controller;
      const deadline = Date.now() + timeoutMs;
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        let since = explicitSince;
        if (fromEnd && since === undefined) {
          if (regex && target.client.terminalBuffer) {
            const snapBuf = await target.client.terminalBuffer(id, { tailLines: 1, signal });
            since = snapBuf.cursor ?? snapBuf.info.cursor ?? 0;
          } else {
            since = (await target.client.getTerminal?.(id, signal))?.cursor;
          }
        }
        let match = regex && patternRaw ? waitMatcher(patternRaw, regex) : null;
        let retryMs = WAIT_RETRY_MS;
        while (!signal.aborted && Date.now() < deadline) {
          const startCursor = since;
          let canResumeMatch = true;
          const stream = target.client.streamTerminal(id, signal, since !== undefined ? { since } : undefined);
          for await (const msg of stream) {
            if (signal.aborted) break;
            if (msg.type === "data") {
              if (msg.cursor !== undefined) {
                if (since !== undefined && msg.cursor <= since) continue;
                since = msg.cursor;
              }
              if (!match || !regex) continue;
              canResumeMatch = msg.cursor !== undefined;
              // Never join two parts of a pattern across lost PTY output.
              if (msg.truncated && patternRaw) match = waitMatcher(patternRaw, regex);
              const acc = match(stripAnsi ? stripAnsiForMatch(msg.data) : msg.data);
              if (acc !== null) {
                const lines = acc.split("\n");
                const matchedLine = [...lines].reverse().find((l) => regex.test(l)) ?? "";
                const tail = lines.slice(-12).join("\n");
                return {
                  data: {
                    matched: true,
                    terminalId: id,
                    pattern: patternRaw,
                    matchedLine,
                    tail,
                    cursor: since ?? 0,
                  },
                  renderText: () => `Matched /${patternRaw}/ on ${id}: ${matchedLine}`,
                };
              }
            } else if (msg.type === "exit") {
              if (waitExit) {
                return {
                  data: { exited: true, terminalId: id, exitCode: msg.exitCode, cursor: since ?? 0 },
                  renderText: () => `Terminal ${id} exited (${msg.exitCode})`,
                };
              }
              throw new CliError({
                exitCode: EXIT_CONFLICT,
                code: "terminal_exited",
                message: `Terminal ${id} exited (${msg.exitCode}) before matching pattern`,
              });
            }
          }
          // A clean EOF can precede the PTY exit. Resume without extending the original timeout.
          const remaining = deadline - Date.now();
          if (signal.aborted || remaining <= 0) break;
          // A cursorless Host may replay the whole buffer on the next attachment.
          if (!canResumeMatch && patternRaw && regex) match = waitMatcher(patternRaw, regex);
          if (since !== startCursor) retryMs = WAIT_RETRY_MS;
          await delay(Math.min(retryMs, remaining), undefined, { signal });
          retryMs = Math.min(1_000, retryMs * 2);
        }
      } catch (err) {
        if (!signal.aborted || err instanceof CliError) throw err;
      } finally {
        clearTimeout(timer);
        controller.abort();
        target.close();
      }
      throw new CliError({
        exitCode: EXIT_CONFLICT,
        code: "wait_timeout",
        message: `Timed out waiting for terminal ${id}`,
      });
    },
  });

  // ── terminal resize ──
  registry.register({
    family: "terminal",
    subcommand: "resize",
    summary: "Resize a Host-managed Terminal PTY",
    usage: "ramulus terminal resize <termId> --cols <n> --rows <n> [--json]",
    flags: [
      { name: "cols", type: "integer", required: true, description: "Terminal columns" },
      { name: "rows", type: "integer", required: true, description: "Terminal rows" },
    ],
    mutating: true,
    requiredCapabilities: ["terminal.use"],
    handler: async ({ parsed, args, env }) => {
      const id = args[0] ?? flagStr(parsed, "id");
      const cols = flagInt(parsed, "cols");
      const rows = flagInt(parsed, "rows");
      if (!id || !cols || !rows) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus terminal resize <termId> --cols <n> --rows <n>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        await target.client.terminalResize(id, { cols, rows });
        return { data: { terminalId: id, cols, rows }, renderText: () => `Resized ${id} to ${cols}x${rows}` };
      } finally {
        target.close();
      }
    },
  });

  // ── terminal rename ──
  registry.register({
    family: "terminal",
    subcommand: "rename",
    summary: "Rename a Host-managed Terminal's display title or logical name",
    usage: "ramulus terminal rename <termId> [--title <label>] [--name <slug>] [--json]",
    flags: [
      { name: "title", type: "string", description: "New display title" },
      { name: "name", type: "string", description: "New logical name" },
    ],
    mutating: true,
    requiredCapabilities: ["terminal.use"],
    handler: async ({ parsed, args, env }) => {
      const id = args[0] ?? flagStr(parsed, "id");
      const title = flagStr(parsed, "title");
      const name = flagStr(parsed, "name");
      if (!id || (title === undefined && name === undefined)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus terminal rename <termId> [--title <label>] [--name <slug>]",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.renameTerminal) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Renaming terminals is not supported by this Host",
          });
        }
        const info = await target.client.renameTerminal(id, {
          ...(title !== undefined ? { customTitle: title } : {}),
          ...(name !== undefined ? { name } : {}),
        });
        return { data: info, renderText: () => formatTerminalRow(info) };
      } finally {
        target.close();
      }
    },
  });

  // ── terminal restart ──
  registry.register({
    family: "terminal",
    subcommand: "restart",
    summary: "Restart a Terminal PTY in-place while preserving its terminal ID and metadata",
    usage: "ramulus terminal restart <termId> [--cmd <command>] [--cols <n>] [--rows <n>] [--json]",
    flags: [
      { name: "cmd", aliases: ["command"], type: "string", description: "Optional new initial command" },
      { name: "cols", type: "integer", description: "Optional new columns" },
      { name: "rows", type: "integer", description: "Optional new rows" },
    ],
    mutating: true,
    requiredCapabilities: ["terminal.use"],
    handler: async ({ parsed, args, env }) => {
      const id = args[0] ?? flagStr(parsed, "id");
      if (!id) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus terminal restart <termId>",
        });
      }
      const cols = flagInt(parsed, "cols");
      const rows = flagInt(parsed, "rows");
      const command = flagStr(parsed, "cmd", "command");
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.restartTerminal) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Restarting terminals is not supported by this Host",
          });
        }
        const info = await target.client.restartTerminal(id, {
          ...(cols !== undefined ? { cols } : {}),
          ...(rows !== undefined ? { rows } : {}),
          ...(command !== undefined ? { command } : {}),
        });
        return { data: info, renderText: () => `Restarted ${formatTerminalRow(info)}` };
      } finally {
        target.close();
      }
    },
  });

  // ── terminal close ──
  registry.register({
    family: "terminal",
    subcommand: "close",
    summary: "Close and terminate a Host-managed Terminal",
    usage: "ramulus terminal close <termId> [--json]",
    flags: [{ name: "id", type: "string", description: "Terminal ID" }],
    mutating: true,
    requiredCapabilities: ["terminal.use"],
    handler: async ({ parsed, args, env }) => {
      const id = args[0] ?? flagStr(parsed, "id");
      if (!id) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus terminal close <termId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        await target.client.closeTerminal(id);
        return { data: { terminalId: id, closed: true }, renderText: () => `Closed terminal ${id}` };
      } finally {
        target.close();
      }
    },
  });

  // ── terminal hooks (opt-in interactive terminal agent status hooks) ──
  registry.register({
    family: "terminal",
    subcommand: "hooks",
    summary: "Inspect, install, or uninstall opt-in terminal activity hooks for Claude Code, Codex, and OpenCode",
    usage: "ramulus terminal hooks [status|install|uninstall] [--agent claude|codex|opencode|all] [--json]",
    flags: [
      {
        name: "agent",
        type: "string",
        description: "Target agent config: claude, codex, opencode, or all (default all)",
      },
    ],
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const action = (args[0] ?? "status").toLowerCase();
      if (action !== "status" && action !== "install" && action !== "uninstall") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_action",
          message: "Usage: ramulus terminal hooks [status|install|uninstall] [--agent claude|codex|opencode|all]",
        });
      }
      const agentRaw = (flagStr(parsed, "agent") ?? "all").toLowerCase();
      const validAgents: readonly TerminalActivityHookAgent[] = ["claude", "codex", "opencode"];
      let agents: TerminalActivityHookAgent[] | undefined;
      if (agentRaw !== "all") {
        const picked = agentRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        for (const item of picked) {
          if (!validAgents.includes(item as TerminalActivityHookAgent)) {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "invalid_agent",
              message: `Unknown --agent value "${item}". Expected claude, codex, opencode, or all.`,
            });
          }
        }
        agents = picked as TerminalActivityHookAgent[];
      }
      const hookOpts = { ...(agents ? { agents } : {}), env };
      const results =
        action === "install"
          ? installTerminalActivityHooks(hookOpts)
          : action === "uninstall"
            ? uninstallTerminalActivityHooks(hookOpts)
            : inspectTerminalActivityHooks(hookOpts);
      return {
        data: { action, hooks: results },
        renderText: () =>
          results
            .map((r) => `${r.agent.padEnd(9)} ${r.installed ? "installed" : "not installed"}  (${r.configPath})`)
            .join("\n"),
      };
    },
  });
}
