// Clean, redacted Markdown & JSON conversation exporter for Ramulus sessions.
import {
  degradeRamulusMarkup,
  type HistoryExportResult,
  type HistorySessionSummary,
  type Item,
  type Turn,
} from "@ramulus/core";
import { capHeadTail, sanitizeHistoryText } from "./indexer.ts";

export interface ExportConversationOptions {
  format: "markdown" | "json";
  includeTools?: boolean;
  includeReasoning?: boolean;
}

function safeFilenameSlug(title: string, fallback: string): string {
  const cleaned = sanitizeHistoryText(title)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
  return cleaned || fallback.replace(/[^A-Za-z0-9_-]+/gu, "-").slice(0, 48) || "session";
}

function formatIso(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return "";
  try {
    return new Date(ts).toISOString();
  } catch {
    return "";
  }
}

export function exportRamulusSession(params: {
  session: HistorySessionSummary;
  turns: readonly Turn[];
  items: readonly Item[];
  options: ExportConversationOptions;
}): HistoryExportResult {
  const { session, turns, items, options } = params;
  const includeTools = options.includeTools !== false;
  const includeReasoning = options.includeReasoning === true;
  const slug = safeFilenameSlug(session.title, session.agentId ?? session.key);

  const itemsByTurn = new Map<string, Item[]>();
  for (const item of items) {
    const arr = itemsByTurn.get(item.turnId) ?? [];
    arr.push(item);
    itemsByTurn.set(item.turnId, arr);
  }
  for (const arr of itemsByTurn.values()) {
    arr.sort((a, b) => a.order - b.order);
  }

  const orderedTurns = [...turns].sort((a, b) => a.index - b.index);

  if (options.format === "json") {
    const exportedTurns = orderedTurns.map((turn) => {
      const rawItems = itemsByTurn.get(turn.id) ?? [];
      const sanitizedItems = rawItems
        .filter((it) => {
          if (it.kind === "reasoning" && !includeReasoning) return false;
          if (it.kind === "tool_call" && !includeTools) return false;
          if (it.kind === "permission_request") return false;
          if (it.kind === "follow_up" && (it.status === "withdrawn" || it.action === "compact")) return false;
          return true;
        })
        .map((it) => {
          switch (it.kind) {
            case "user_message":
              return { kind: it.kind, text: sanitizeHistoryText(it.text), createdAt: it.createdAt };
            case "agent_message":
              return { kind: it.kind, text: sanitizeHistoryText(it.text), createdAt: it.createdAt };
            case "reasoning":
              return { kind: it.kind, text: sanitizeHistoryText(it.text), createdAt: it.createdAt };
            case "tool_call":
              return {
                kind: it.kind,
                toolKind: it.toolKind,
                title: sanitizeHistoryText(it.title),
                status: it.status,
                exitCode: it.exitCode,
                files: [...new Set([...it.diffs.map((d) => d.path), ...it.locations.map((l) => l.path)])],
                output: it.output ? sanitizeHistoryText(capHeadTail(it.output, 4096, 2048)) : "",
                createdAt: it.createdAt,
              };
            case "error":
              return {
                kind: it.kind,
                code: it.code,
                message: sanitizeHistoryText(it.message),
                createdAt: it.createdAt,
              };
            case "agent_report":
              return {
                kind: it.kind,
                status: it.status,
                summary: sanitizeHistoryText(it.summary),
                findings: it.findings.map((f) => ({
                  severity: f.severity,
                  title: sanitizeHistoryText(f.title),
                  detail: sanitizeHistoryText(f.detail),
                })),
                nextAction: it.nextAction ? sanitizeHistoryText(it.nextAction) : null,
                createdAt: it.createdAt,
              };
            case "note":
              return { kind: it.kind, text: sanitizeHistoryText(it.text), createdAt: it.createdAt };
            case "plan":
              return {
                kind: it.kind,
                entries: it.entries.map((e) => ({ status: e.status, text: sanitizeHistoryText(e.text) })),
                createdAt: it.createdAt,
              };
            default:
              return { kind: it.kind, createdAt: it.createdAt };
          }
        });
      return {
        index: turn.index,
        status: turn.status,
        startedAt: turn.startedAt,
        endedAt: turn.endedAt,
        items: sanitizedItems,
      };
    });

    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      session: {
        ...session,
        title: sanitizeHistoryText(session.title),
        preview: session.preview ? sanitizeHistoryText(session.preview) : null,
      },
      turns: exportedTurns,
    };
    return {
      filename: `${slug}.json`,
      mime: "application/json; charset=utf-8",
      content: JSON.stringify(payload, null, 2),
    };
  }

  // Markdown format
  const lines: string[] = [
    `# ${sanitizeHistoryText(session.title)}`,
    "",
    `- **Origin**: Ramulus`,
    `- **Executor**: ${session.executor}${session.model ? ` (${session.model})` : ""}`,
    ...(session.workspaceName
      ? [`- **Workspace**: ${session.workspaceName}${session.branch ? ` · \`${session.branch}\`` : ""}`]
      : []),
    `- **Turns**: ${orderedTurns.length}`,
    `- **Updated**: ${formatIso(session.updatedAt)}`,
    "",
  ];

  for (const turn of orderedTurns) {
    lines.push(`## Turn ${turn.index}${turn.startedAt ? ` · ${formatIso(turn.startedAt)}` : ""}`, "");
    const turnItems = itemsByTurn.get(turn.id) ?? [];
    for (const item of turnItems) {
      switch (item.kind) {
        case "user_message":
          lines.push("### User", "", degradeRamulusMarkup(sanitizeHistoryText(item.text), "rich-markdown"), "");
          break;
        case "agent_message":
          lines.push("### Assistant", "", degradeRamulusMarkup(sanitizeHistoryText(item.text), "rich-markdown"), "");
          break;
        case "reasoning":
          if (includeReasoning && item.text.trim()) {
            lines.push(
              "<details><summary>Reasoning</summary>",
              "",
              sanitizeHistoryText(item.text),
              "",
              "</details>",
              "",
            );
          }
          break;
        case "tool_call":
          if (includeTools) {
            lines.push(
              `- **Tool (${item.toolKind})**: \`${sanitizeHistoryText(item.title)}\` — ${item.status}${item.exitCode !== null ? ` (exit ${item.exitCode})` : ""}`,
            );
            if (item.diffs.length > 0) {
              lines.push(`  - Modified: ${item.diffs.map((d) => `\`${d.path}\``).join(", ")}`);
            }
            if (item.output.trim()) {
              lines.push("  ```text", sanitizeHistoryText(capHeadTail(item.output, 2048, 1024)), "  ```");
            }
            lines.push("");
          }
          break;
        case "error":
          lines.push(`> **Error (${item.code})**: ${sanitizeHistoryText(item.message)}`, "");
          break;
        case "agent_report":
          lines.push(`### Report (${item.status})`, "", sanitizeHistoryText(item.summary), "");
          for (const f of item.findings) {
            lines.push(`- **[${f.severity}] ${sanitizeHistoryText(f.title)}**: ${sanitizeHistoryText(f.detail)}`);
          }
          if (item.nextAction) lines.push("", `Next action: ${sanitizeHistoryText(item.nextAction)}`);
          lines.push("");
          break;
        case "note":
          lines.push(`> ${sanitizeHistoryText(item.text)}`, "");
          break;
        case "plan":
          lines.push("### Plan", "");
          for (const e of item.entries) {
            const box = e.status === "completed" ? "[x]" : e.status === "in_progress" ? "[~]" : "[ ]";
            lines.push(`- ${box} ${sanitizeHistoryText(e.text)}`);
          }
          lines.push("");
          break;
        default:
          break;
      }
    }
  }

  return {
    filename: `${slug}.md`,
    mime: "text/markdown; charset=utf-8",
    content: `${lines.join("\n").trimEnd()}\n`,
  };
}
