// Rich-text clipboard conversion & multi-format conversation export (Markdown, standalone HTML, Print/PDF, JSON).
import type { ConversationState, HostClient } from "@ramulus/client";
import {
  type Agent,
  degradeRamulusMarkup,
  type GenuiSurfaceDocument,
  type Item,
  type ItemOf,
  inferGenuiTitleFromHtml,
  parseGenuiDirectiveLine,
  parseGenuiFenceHeader,
  type Turn,
} from "@ramulus/core";
import { type Locale, type MessageKey, translateLoaded } from "@ramulus/i18n/runtime";
import { saveClientFileDetailed } from "../platform-io.ts";
import { buildStandaloneGenuiExportHtml, readRamulusVisualSnapshot } from "./rich/genui-kit.ts";
import { copyRichMarkdown, markdownToPlainText, markdownToRichHtml, stripMarkdownForSpeech } from "./rich-copy.ts";

export { copyRichMarkdown, markdownToPlainText, markdownToRichHtml, stripMarkdownForSpeech };

export type ChatExportFormat = "md" | "html" | "pdf" | "json";

export interface ExportChatInput {
  agent: Pick<Agent, "id" | "title" | "executor" | "model" | "effort" | "workspaceId" | "createdAt" | "updatedAt">;
  workspaceName?: string | null | undefined;
  turns: readonly Turn[];
  items: readonly Item[];
  exportedAt?: number | undefined;
  /** Optional map of resolved Host-persisted `::genui{id=...}` surfaces to preserve in Markdown/HTML/PDF export. */
  genuiDocs?: ReadonlyMap<string, GenuiSurfaceDocument> | Record<string, GenuiSurfaceDocument> | undefined;
  /** Locale for exported headings and HTML `lang` attribute (defaults to `"en"` when omitted). */
  locale?: Locale | undefined;
}

function tx(locale: Locale, key: MessageKey): string {
  const translated = translateLoaded(locale, key);
  if (translated !== key) return translated;
  switch (key) {
    case "export.conversation":
      return "Conversation";
    case "export.exported":
      return "Exported";
    case "export.executor":
      return "Executor";
    case "export.workspace":
      return "Workspace";
    case "export.user":
      return "User";
    case "export.assistant":
      return "Assistant";
    case "export.attachments":
      return "Attachments (file contents omitted)";
    case "export.incomplete":
      return "The full conversation could not be loaded. Reconnect and try again.";
    case "export.interactiveView":
      return "Interactive view";
    case "export.downloadUnavailable":
      return "Download is unavailable in this environment";
    case "export.printUnavailable":
      return "Print is unavailable in this environment";
    case "export.printFrameUnavailable":
      return "Print frame unavailable";
    default:
      return key;
  }
}

/** Collect full turns outside the reader's evictable window, anchored at the newest page. */
export async function readConversationForExport(
  client: Pick<HostClient, "conversation">,
  agentId: string,
  current: ConversationState,
  locale: Locale,
): Promise<Pick<ExportChatInput, "items" | "turns">> {
  if (!current.hasMore && !current.hasNewer) return current;
  const incomplete = () => new Error(tx(locale, "export.incomplete"));
  const read = async (beforeTurn?: number) => {
    let lostData = false;
    const page = await client.conversation(agentId, {
      ...(beforeTurn === undefined ? {} : { beforeTurn }),
      compact: true,
      limit: 100,
      maxBytes: 2 * 1024 * 1024,
      onDecodeIssues: (issues) => {
        lostData ||= issues.length > 0;
      },
    });
    if (lostData || page.agentId !== agentId || page.incremental || page.unchanged || !page.turns.length) {
      throw incomplete();
    }
    return page;
  };
  // Starting from a history search must include both sides of the jump.
  // Walking backwards also bounds the export when new turns keep arriving.
  let page = current.hasNewer ? await read() : current;
  if (page.hasNewer) throw incomplete();
  const turns = new Map<string, Turn>();
  const items = new Map<string, Item>();
  let before = Number.POSITIVE_INFINITY;
  for (;;) {
    const oldest = page.turns[0]?.index;
    if (oldest == null || oldest >= before) throw incomplete();
    for (const turn of page.turns) {
      if (!turns.has(turn.id)) turns.set(turn.id, turn);
    }
    for (const item of page.items) {
      if (!items.has(item.id)) items.set(item.id, item);
    }
    if (!page.hasMore) break;
    before = oldest;
    page = await read(before);
  }
  return { turns: [...turns.values()].sort((a, b) => a.index - b.index), items: [...items.values()] };
}

function lookupGenuiDoc(docs: ExportChatInput["genuiDocs"], id: string): GenuiSurfaceDocument | undefined {
  if (!docs || !id) return undefined;
  return docs instanceof Map ? docs.get(id) : (docs as Record<string, GenuiSurfaceDocument>)[id];
}

type AssistantExportChunk =
  | { kind: "markdown"; text: string }
  | {
      kind: "genui";
      title: string;
      summary: string | null;
      height: number;
      doc: Pick<GenuiSurfaceDocument, "title" | "html" | "libs">;
    };

function splitAssistantMarkdownForExport(
  markdown: string,
  genuiDocs?: ExportChatInput["genuiDocs"],
  locale: Locale = "en",
): AssistantExportChunk[] {
  if (!markdown) return [];
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const chunks: AssistantExportChunk[] = [];
  let mdBuf: string[] = [];
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;
  let activeGenuiMeta: ReturnType<typeof parseGenuiFenceHeader> = null;
  let activeGenuiLines: string[] | null = null;

  const flushMd = () => {
    if (mdBuf.length === 0) return;
    const text = mdBuf.join("\n");
    mdBuf = [];
    if (text.trim()) chunks.push({ kind: "markdown", text });
  };

  for (const line of lines) {
    const trimmed = line.replace(/^[ \t]{0,3}/, "");
    if (openFenceChar) {
      const closeRe = openFenceChar === "`" ? /^(`{3,})[ \t]*$/ : /^(~{3,})[ \t]*$/;
      const m = closeRe.exec(trimmed);
      if (m?.[1] && m[1].length >= openFenceLen) {
        if (activeGenuiMeta && activeGenuiLines !== null) {
          const html = activeGenuiLines.join("\n").trim();
          if (html) {
            const title =
              activeGenuiMeta.title ?? inferGenuiTitleFromHtml(html) ?? tx(locale, "export.interactiveView");
            chunks.push({
              kind: "genui",
              title,
              summary: activeGenuiMeta.summary ?? null,
              height: activeGenuiMeta.height ?? 380,
              doc: { title, html, libs: activeGenuiMeta.libs },
            });
          }
          activeGenuiMeta = null;
          activeGenuiLines = null;
        } else {
          mdBuf.push(line);
        }
        openFenceChar = null;
        openFenceLen = 0;
        continue;
      }
      if (activeGenuiLines !== null) activeGenuiLines.push(line);
      else mdBuf.push(line);
      continue;
    }

    const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (openMatch?.[1]) {
      const ch = openMatch[1][0] as "`" | "~";
      const info = (openMatch[2] ?? "").trim();
      if (ch === "~" || !info.includes("`")) {
        openFenceChar = ch;
        openFenceLen = openMatch[1].length;
        const fenceMeta = parseGenuiFenceHeader(info);
        if (fenceMeta) {
          flushMd();
          activeGenuiMeta = fenceMeta;
          activeGenuiLines = [];
        } else {
          mdBuf.push(line);
        }
        continue;
      }
    }

    const directive = parseGenuiDirectiveLine(line);
    if (directive) {
      const resolved = lookupGenuiDoc(genuiDocs, directive.id);
      if (resolved) {
        flushMd();
        chunks.push({
          kind: "genui",
          title: resolved.title || directive.title || tx(locale, "export.interactiveView"),
          summary: resolved.summary ?? null,
          height: directive.height ?? resolved.heightHint ?? 380,
          doc: resolved,
        });
        continue;
      }
    }

    mdBuf.push(line);
  }
  flushMd();
  return chunks;
}

function enrichDirectivesForMarkdownExport(
  markdown: string,
  genuiDocs?: ExportChatInput["genuiDocs"],
  locale: Locale = "en",
): string {
  if (!genuiDocs || !markdown.includes("::genui{")) return markdown;
  return markdown
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => {
      const dir = parseGenuiDirectiveLine(line);
      if (!dir) return line;
      const resolved = lookupGenuiDoc(genuiDocs, dir.id);
      if (!resolved) return line;
      const title = resolved.title || dir.title || tx(locale, "export.interactiveView");
      return resolved.summary ? `> **${title}** — ${resolved.summary}` : `> **${title}** *(Ramulus GenUI)*`;
    })
    .join("\n");
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

/** Builds a clean, portable filename for downloaded conversation exports. */
export function sanitizeExportFilename(title: string, ext: string): string {
  const withoutControls = Array.from(title.trim(), (ch) => (ch.charCodeAt(0) < 32 ? "-" : ch)).join("");
  const clean = withoutControls
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
  const base = clean || "ramulus-conversation";
  const normalizedExt = ext.replace(/^\./, "");
  return `${base}.${normalizedExt}`;
}

interface ExportTurnSection {
  turn: Turn;
  userMessages: ItemOf<"user_message">[];
  assistantMessages: ItemOf<"agent_message">[];
  toolCalls: ItemOf<"tool_call">[];
  errors: ItemOf<"error">[];
}

function collectExportSections(turns: readonly Turn[], items: readonly Item[]): ExportTurnSection[] {
  const sortedTurns = [...turns].filter((t) => t.index > 0).sort((a, b) => a.index - b.index);
  const byTurn = new Map<string, Item[]>();
  for (const item of items) {
    const list = byTurn.get(item.turnId);
    if (list) list.push(item);
    else byTurn.set(item.turnId, [item]);
  }
  return sortedTurns.map((turn) => {
    const list = (byTurn.get(turn.id) ?? []).sort((a, b) => a.order - b.order);
    return {
      turn,
      userMessages: list.filter((it): it is ItemOf<"user_message"> => it.kind === "user_message"),
      assistantMessages: list.filter((it): it is ItemOf<"agent_message"> => it.kind === "agent_message"),
      toolCalls: list.filter((it): it is ItemOf<"tool_call"> => it.kind === "tool_call"),
      errors: list.filter((it): it is ItemOf<"error"> => it.kind === "error"),
    };
  });
}

function formatIsoTimestamp(ms: number): string {
  try {
    return new Date(ms).toISOString();
  } catch {
    return String(ms);
  }
}

/** Formats an entire conversation into clean portable Markdown with title, timestamp, and turns. */
export function formatChatAsMarkdown(input: ExportChatInput): string {
  const locale: Locale = input.locale ?? "en";
  const exportedAt = input.exportedAt ?? Date.now();
  const sections = collectExportSections(input.turns, input.items);
  const title = input.agent.title.trim() || tx(locale, "export.conversation");

  const metaLines = [
    `- ${tx(locale, "export.exported")}: ${formatIsoTimestamp(exportedAt)}`,
    `- ${tx(locale, "export.executor")}: ${input.agent.executor}${input.agent.model ? ` (${input.agent.model})` : ""}`,
  ];
  if (input.workspaceName) metaLines.push(`- ${tx(locale, "export.workspace")}: ${input.workspaceName}`);

  const lines: string[] = [`# ${title}`, "", ...metaLines, ""];

  for (const sec of sections) {
    const hasContent = sec.userMessages.length > 0 || sec.assistantMessages.length > 0 || sec.errors.length > 0;
    if (!hasContent) continue;
    lines.push("---", "");
    for (const msg of sec.userMessages) {
      lines.push(`## ${tx(locale, "export.user")}`, "", degradeRamulusMarkup(msg.text, "rich-markdown"), "");
      if (msg.attachments?.length) {
        lines.push(tx(locale, "export.attachments"), "");
        for (const attachment of msg.attachments) {
          const entry = `${attachment.name} (${attachment.mime || attachment.kind})`.replace(/[\r\n]+/g, " ");
          // Use a longer delimiter than any run of backticks in the filename.
          const fence = "`".repeat(1 + Math.max(0, ...(entry.match(/`+/g) ?? []).map((s) => s.length)));
          lines.push(`- ${fence} ${entry} ${fence}`);
        }
        lines.push("");
      }
    }
    for (const msg of sec.assistantMessages) {
      const enriched = enrichDirectivesForMarkdownExport(msg.text, input.genuiDocs, locale);
      lines.push(`## ${tx(locale, "export.assistant")}`, "", degradeRamulusMarkup(enriched, "rich-markdown"), "");
    }
    for (const err of sec.errors) {
      lines.push(`> [!WARNING]`, `> ${err.code}: ${err.message}`, "");
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

/** Formats an entire conversation into a self-contained, warm-styled standalone HTML document (zero external deps). */
export function formatChatAsHtml(input: ExportChatInput): string {
  const locale: Locale = input.locale ?? "en";
  const exportedAt = input.exportedAt ?? Date.now();
  const sections = collectExportSections(input.turns, input.items);
  const title = input.agent.title.trim() || tx(locale, "export.conversation");
  const iso = formatIsoTimestamp(exportedAt);
  const metaParts = [
    `${input.agent.executor}${input.agent.model ? ` / ${input.agent.model}` : ""}`,
    input.workspaceName ? input.workspaceName : null,
    iso,
  ].filter(Boolean);

  const bodyBlocks: string[] = [];
  for (const sec of sections) {
    for (const msg of sec.userMessages) {
      const cleaned = degradeRamulusMarkup(msg.text, "plain");
      const attachments = msg.attachments?.length
        ? `<p>${escapeHtml(tx(locale, "export.attachments"))}</p><ul>${msg.attachments
            .map((a) => `<li>${escapeHtml(a.name)} (${escapeHtml(a.mime || a.kind)})</li>`)
            .join("")}</ul>`
        : "";
      bodyBlocks.push(
        `<section class="turn turn-user"><div class="role">${escapeHtml(tx(locale, "export.user"))}</div><div class="bubble">${escapeHtml(cleaned).replace(/\n/g, "<br>")}${attachments}</div></section>`,
      );
    }
    for (const msg of sec.assistantMessages) {
      const chunks = splitAssistantMarkdownForExport(msg.text, input.genuiDocs, locale);
      const snapshot = chunks.some((c) => c.kind === "genui") ? readRamulusVisualSnapshot() : null;
      const renderedParts = chunks.map((chunk) => {
        if (chunk.kind === "markdown" || !snapshot) {
          return chunk.kind === "markdown" ? markdownToRichHtml(chunk.text) : "";
        }
        const standalone = buildStandaloneGenuiExportHtml(chunk.doc, snapshot);
        const safeHeight = Math.max(160, Math.min(900, chunk.height));
        const capHtml = `<figcaption class="export-genui-cap"><strong>${escapeHtml(chunk.title)}</strong>${chunk.summary ? `<span>${escapeHtml(chunk.summary)}</span>` : ""}</figcaption>`;
        return `<figure class="export-genui">${capHtml}<iframe class="export-genui-frame" title="${escapeHtml(chunk.title)}" sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer" style="height:${safeHeight}px" srcdoc="${escapeHtml(standalone)}"></iframe></figure>`;
      });
      bodyBlocks.push(
        `<section class="turn turn-assistant"><div class="role">${escapeHtml(tx(locale, "export.assistant"))}</div><div class="prose">${renderedParts.join("\n")}</div></section>`,
      );
    }
    for (const err of sec.errors) {
      bodyBlocks.push(
        `<section class="turn turn-error"><div class="role">${escapeHtml(err.code)}</div><p>${escapeHtml(err.message)}</p></section>`,
      );
    }
  }

  return `<!doctype html>
<html lang="${escapeHtml(locale)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light dark;--bg:#fbfcfa;--card:#ffffff;--user:#e7f1eb;--code:#e8eee8;--text:#1d2722;--muted:#57655e;--border:#d6e0d8;--accent:#276952;--warn:#b63b40;}
@media screen and (prefers-color-scheme:dark){:root{--bg:#131815;--card:#171d1a;--user:#1f3027;--code:#0f1411;--text:#e8efe9;--muted:#9fb0a5;--border:#2b3630;--accent:#84cfa8;--warn:#f0898d;}}
*{box-sizing:border-box;}
body{margin:0;padding:32px 20px 64px;background:var(--bg);color:var(--text);font:15px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;}
main{max-width:780px;margin:0 auto;}
header{padding-bottom:18px;margin-bottom:26px;border-bottom:1px solid var(--border);}
header h1{margin:0 0 8px;font-size:24px;line-height:1.3;letter-spacing:-0.01em;}
.meta{font-size:13px;color:var(--muted);}
.turn{margin:0 0 22px;}
.role{font-size:11.5px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:var(--muted);margin:0 0 6px;}
.turn-user .bubble{display:inline-block;max-width:100%;padding:12px 16px;border-radius:18px;background:var(--user);color:var(--text);white-space:pre-wrap;overflow-wrap:anywhere;}
.turn-assistant{padding:16px 20px;border-radius:20px;background:var(--card);border:1px solid var(--border);}
.turn-error{padding:12px 16px;border-radius:16px;border:1px solid var(--warn);color:var(--warn);}
.prose p:first-child{margin-top:0;}
.prose p:last-child{margin-bottom:0;}
.prose pre{padding:12px 14px;border-radius:12px;background:var(--code);overflow-x:auto;font:13px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;}
.prose code{font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--code);padding:1px 5px;border-radius:6px;}
.prose pre code{background:none;padding:0;}
.prose table{width:100%;border-collapse:collapse;margin:14px 0;font-size:14px;}
.prose th,.prose td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--border);}
.prose th{font-weight:600;background:var(--code);}
.prose blockquote{margin:12px 0;padding:6px 14px;border-left:3px solid var(--accent);color:var(--muted);}
.prose a{color:var(--accent);}
.export-genui{margin:14px 0;border-radius:16px;border:1px solid var(--border);background:var(--bg);overflow:hidden;}
.export-genui-cap{display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:8px 14px;border-bottom:1px solid var(--border);font-size:12.5px;}
.export-genui-cap span{color:var(--muted);}
.export-genui-frame{display:block;width:100%;border:0;background:transparent;}
@media print{:root{color-scheme:light;}body{background:#fff;color:#111;padding:0;}.turn-assistant{border-color:#ddd;break-inside:avoid;}.export-genui{break-inside:avoid;}pre{white-space:pre-wrap;}}
</style>
</head>
<body>
<main>
<header>
<h1>${escapeHtml(title)}</h1>
<div class="meta">${escapeHtml(metaParts.join(" · "))}</div>
</header>
${bodyBlocks.join("\n")}
</main>
</body>
</html>`;
}

/** Formats a conversation into sanitized structured JSON with metadata, turns, and items. */
export function formatChatAsJson(input: ExportChatInput): string {
  const exportedAt = input.exportedAt ?? Date.now();
  const sortedTurns = [...input.turns].sort((a, b) => a.index - b.index);
  const sortedItems = [...input.items]
    .filter((it) => it.kind !== "permission_request")
    .sort((a, b) => a.createdAt - b.createdAt || a.order - b.order);

  const sanitizedItems = sortedItems.map((it) => {
    switch (it.kind) {
      case "user_message":
        return {
          id: it.id,
          turnId: it.turnId,
          order: it.order,
          createdAt: it.createdAt,
          kind: it.kind,
          text: it.text,
          mentions: it.mentions,
          attachments: (it.attachments ?? []).map((a) => ({
            id: a.id,
            kind: a.kind,
            name: a.name,
            mime: a.mime,
            size: a.size,
          })),
        };
      case "agent_message":
        return {
          id: it.id,
          turnId: it.turnId,
          order: it.order,
          createdAt: it.createdAt,
          kind: it.kind,
          text: it.text,
        };
      case "reasoning":
        return {
          id: it.id,
          turnId: it.turnId,
          order: it.order,
          createdAt: it.createdAt,
          kind: it.kind,
          text: it.text,
        };
      case "tool_call":
        return {
          id: it.id,
          turnId: it.turnId,
          order: it.order,
          createdAt: it.createdAt,
          kind: it.kind,
          toolKind: it.toolKind,
          title: it.title,
          status: it.status,
          exitCode: it.exitCode,
        };
      case "plan":
        return {
          id: it.id,
          turnId: it.turnId,
          order: it.order,
          createdAt: it.createdAt,
          kind: it.kind,
          entries: it.entries,
        };
      case "error":
        return {
          id: it.id,
          turnId: it.turnId,
          order: it.order,
          createdAt: it.createdAt,
          kind: it.kind,
          code: it.code,
          message: it.message,
        };
      case "note":
        return {
          id: it.id,
          turnId: it.turnId,
          order: it.order,
          createdAt: it.createdAt,
          kind: it.kind,
          text: it.text,
        };
      default:
        return {
          id: it.id,
          turnId: it.turnId,
          order: it.order,
          createdAt: it.createdAt,
          kind: it.kind,
        };
    }
  });

  const payload = {
    schemaVersion: 1,
    exportedAt: formatIsoTimestamp(exportedAt),
    agent: {
      id: input.agent.id,
      title: input.agent.title,
      executor: input.agent.executor,
      model: input.agent.model,
      effort: input.agent.effort,
      workspaceId: input.agent.workspaceId,
      workspaceName: input.workspaceName ?? null,
      createdAt: input.agent.createdAt,
      updatedAt: input.agent.updatedAt,
    },
    turns: sortedTurns.map((turn) => ({
      id: turn.id,
      index: turn.index,
      status: turn.status,
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      message: turn.message,
      ...(turn.usage ? { usage: turn.usage } : {}),
    })),
    items: sanitizedItems,
  };

  return `${JSON.stringify(payload, null, 2)}\n`;
}

/** Downloads or exports a UTF-8 text document cleanly through the unified platform I/O boundary. */
async function downloadTextFile(
  content: string,
  filename: string,
  mimeType: string,
  locale: Locale = "en",
): Promise<{ file: string }> {
  if (typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    throw new Error(tx(locale, "export.downloadUnavailable"));
  }
  const result = await saveClientFileDetailed({ filename, text: content, mimeType });
  if (result.canceled) throw new DOMException("", "AbortError");
  if (!result.saved) throw new Error(tx(locale, "export.downloadUnavailable"));
  return { file: result.filename ?? filename };
}

/** Prints a standalone HTML conversation document via a hidden iframe (Electron Desktop & browsers). */
function printChatAsPdf(html: string, locale: Locale = "en"): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof document === "undefined" || !document.body) {
      reject(new Error(tx(locale, "export.printUnavailable")));
      return;
    }
    const iframe = document.createElement("iframe");
    iframe.setAttribute("aria-hidden", "true");
    iframe.style.position = "fixed";
    iframe.style.right = "0";
    iframe.style.bottom = "0";
    iframe.style.width = "0";
    iframe.style.height = "0";
    iframe.style.border = "0";
    iframe.style.opacity = "0";
    iframe.style.pointerEvents = "none";

    let cleaned = false;
    let fallbackCleanupTimer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (fallbackCleanupTimer) {
        clearTimeout(fallbackCleanupTimer);
        fallbackCleanupTimer = null;
      }
      iframe.remove();
    };

    let printed = false;
    const triggerPrint = () => {
      if (printed) return;
      printed = true;
      try {
        const win = iframe.contentWindow;
        if (!win || typeof win.print !== "function") {
          cleanup();
          reject(new Error(tx(locale, "export.printFrameUnavailable")));
          return;
        }
        win.addEventListener?.("afterprint", cleanup, { once: true });
        win.focus();
        win.print();
        fallbackCleanupTimer = setTimeout(cleanup, 60_000);
        resolve();
      } catch (err) {
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    };

    iframe.onload = triggerPrint;
    try {
      iframe.srcdoc = html;
      document.body.appendChild(iframe);
      // Fallback for environments (like tests or fast synthetic frames) where onload does not fire for srcdoc.
      setTimeout(triggerPrint, 30);
    } catch (err) {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/** Executes the selected conversation export format and returns the exported filename. */
export async function exportConversation(format: ChatExportFormat, input: ExportChatInput): Promise<{ file: string }> {
  const locale: Locale = input.locale ?? "en";
  const title = input.agent.title || "ramulus-conversation";
  switch (format) {
    case "md": {
      const file = sanitizeExportFilename(title, "md");
      return downloadTextFile(formatChatAsMarkdown(input), file, "text/markdown;charset=utf-8", locale);
    }
    case "html": {
      const file = sanitizeExportFilename(title, "html");
      return downloadTextFile(formatChatAsHtml(input), file, "text/html;charset=utf-8", locale);
    }
    case "json": {
      const file = sanitizeExportFilename(title, "json");
      return downloadTextFile(formatChatAsJson(input), file, "application/json;charset=utf-8", locale);
    }
    case "pdf": {
      const file = sanitizeExportFilename(title, "pdf");
      await printChatAsPdf(formatChatAsHtml(input), locale);
      return { file };
    }
  }
}
