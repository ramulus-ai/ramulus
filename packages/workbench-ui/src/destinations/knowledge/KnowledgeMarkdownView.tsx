// Rich sanitized Markdown renderer for Spec surfaces:
// - Real palette-synced <InlineMermaid> diagrams with click-to-zoom ImageLightbox
// - Interactive code anchor pills [file.ts#L10-L42] -> split-pane jump to exact source line
// - Interactive [[doc]] and relative .md navigation
// - Protected human-authored block callouts (<!-- ramulus:human:start --> ... <!-- ramulus:human:end -->)
// - Interactive task checkboxes with linked Agent / Worktree jump pills
// - Floating glass text-selection annotation pill for Spec inline review comments
// - UnifiedDiffView for Spec Archive Delta and Promote preview
import {
  type DocCodeAnchor,
  type DocTask,
  extractProtocolEnvelopes,
  isSafeRamulusHref,
  type SpecCommentThread,
  type SpecTaskLink,
  type UnifiedDiffFile,
} from "@ramulus/core";
import DOMPurify from "dompurify";
import { type MouseEvent, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { enhanceRenderedHtml, openEntityChipContextMenu } from "../../markdown.tsx";
import { createRamulusMarked } from "../../markdown-extensions.ts";
import { type RamulusEntityIndex, useScopedRamulusEntityIndex } from "../../model/ramulus-entities.ts";
import { openRamulusUri } from "../../model/ramulus-navigation.ts";
import { ShellContext } from "../../shell/context.ts";
import { useImageLightbox } from "../../workbench/rich/ImageLightbox.tsx";
import { InlineMermaid } from "../../workbench/rich/InlineMermaid.tsx";

type Segment =
  | { kind: "markdown"; text: string; startLine: number }
  | { kind: "mermaid"; code: string; startLine: number }
  | { kind: "human"; text: string; startLine: number };

function stripFrontmatter(raw: string): { body: string; lineOffset: number } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!m) return { body: raw, lineOffset: 0 };
  const offset = m[0].split(/\r?\n/).length - 1;
  return { body: raw.slice(m[0].length), lineOffset: offset };
}

// Host templates end in a flat checklist. Only replace an exact, standalone
// match with the interactive rows. Rich and nested lists retain their prose.
function withoutTrailingChecklist(raw: string, tasks: readonly DocTask[]) {
  const first = tasks[0];
  if (!first || first.indent !== 0) return raw;
  const lines = raw.trimEnd().split(/\r?\n/);
  const start = first.line - 1;
  if (start + tasks.length !== lines.length) return raw;
  const preceding = lines[start - 1]?.trim();
  if (preceding && !/^#{1,6}\s/.test(preceding)) return raw;
  for (const [index, task] of tasks.entries()) {
    const line = lines[start + index] ?? "";
    const item = /^[-*+]\s+\[([ xX])\]\s+(.+)$/.exec(line);
    if (
      task.line !== first.line + index ||
      !item ||
      item[2]?.trim() !== task.text ||
      (item[1] !== " ") !== task.checked
    )
      return raw;
    const text = task.text.replace(/^\[#[^\]]+\]\s+/, "");
    if (/[`*[\]<>_~]/.test(text) || text.includes("://")) return raw;
  }
  return lines.slice(0, start).join("\n");
}

function splitMarkdownSegments(raw: string): Segment[] {
  const { body, lineOffset } = stripFrontmatter(raw);
  const envSegments = extractProtocolEnvelopes(body);
  const out: Segment[] = [];
  let currentLine = lineOffset + 1;

  for (const envSeg of envSegments) {
    if (envSeg.kind === "envelope") {
      const lineCount = envSeg.envelope.raw.split("\n").length;
      if (envSeg.envelope.tag === "ramulus:human") {
        out.push({ kind: "human", text: envSeg.envelope.body, startLine: currentLine });
      }
      currentLine += lineCount;
      continue;
    }

    const lines = envSeg.text.split("\n");
    let mdBuf: string[] = [];
    let mdStart = currentLine;

    const flushMd = () => {
      if (mdBuf.length === 0) return;
      const text = mdBuf.join("\n");
      if (text.trim().length > 0) out.push({ kind: "markdown", text, startLine: mdStart });
      mdBuf = [];
    };

    let i = 0;
    while (i < lines.length) {
      const line = lines[i] ?? "";
      const trimmed = line.trim();
      const absLine = currentLine + i;

      if (/^```mermaid\b/i.test(trimmed)) {
        flushMd();
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
          codeLines.push(lines[i] ?? "");
          i++;
        }
        out.push({ kind: "mermaid", code: codeLines.join("\n"), startLine: absLine });
        i++;
        mdStart = currentLine + i;
        continue;
      }

      if (mdBuf.length === 0) mdStart = absLine;
      mdBuf.push(line);
      i++;
    }
    flushMd();
    currentLine += lines.length;
  }
  return out;
}

function rewriteDocLinksOutsideCode(md: string): string {
  if (!md.includes("[[")) return md;
  const lines = md.split("\n");
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  return lines
    .map((line) => {
      const trimmed = line.replace(/^[ \t]{0,3}/, "");
      if (fenceChar) {
        const closeRe = fenceChar === "`" ? /^(`{3,})[ \t]*$/ : /^(~{3,})[ \t]*$/;
        const cm = closeRe.exec(trimmed);
        if (cm?.[1] && cm[1].length >= fenceLen) {
          fenceChar = null;
          fenceLen = 0;
        }
        return line;
      }
      const openM = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
      if (openM?.[1]) {
        const ch = openM[1][0] as "`" | "~";
        if (ch === "~" || !(openM[2] ?? "").includes("`")) {
          fenceChar = ch;
          fenceLen = openM[1].length;
          return line;
        }
      }
      return line
        .split(/(`+[^`]*`+)/g)
        .map((part, idx) =>
          idx % 2 === 1
            ? part
            : part.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, target: string, label?: string) => {
                const cleanTarget = target.trim();
                const text = (label ?? cleanTarget).trim();
                return `[${text}](ramulus-doclink://${encodeURIComponent(cleanTarget)})`;
              }),
        )
        .join("");
    })
    .join("\n");
}

const CODE_ANCHOR_HREF_RE = /^([^#]+)#L(\d+)(?:-L(\d+))?$/;

function escapeHtmlAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const knowledgeMarked = createRamulusMarked({ async: false, gfm: true, breaks: false });

function renderSafeMarkdownHtml(
  md: string,
  brokenAnchorSet: ReadonlySet<string>,
  comments: readonly SpecCommentThread[],
  entityIndex: RamulusEntityIndex,
): string {
  // Convert [[target|label]] doc links cleanly outside fenced & inline code.
  const pre = rewriteDocLinksOutsideCode(md);

  const rawHtml = knowledgeMarked.parse(pre) as string;

  // Add slug IDs on headings for right-inspector TOC scroll.
  const withHeadings = rawHtml.replace(/<(h[1-6])>([\s\S]*?)<\/\1>/gi, (_m, tag: string, inner: string) => {
    const plain = inner.replace(/<[^>]+>/g, "").trim();
    const slug = plain
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]+/gu, "")
      .replace(/\s+/g, "-");
    return `<${tag} id="kn-h-${escapeHtmlAttr(slug)}">${inner}</${tag}>`;
  });

  // Style code-anchor links and doc links cleanly.
  const withLinks = withHeadings.replace(
    /<a\s+href="([^"]+)"([^>]*)>([\s\S]*?)<\/a>/gi,
    (_m, href: string, _rest: string, inner: string) => {
      if (href.startsWith("ramulus-doclink://")) {
        const docTarget = decodeURIComponent(href.slice("ramulus-doclink://".length));
        return `<a href="#" class="kn-doclink" data-kn-doclink="${escapeHtmlAttr(docTarget)}">${inner}</a>`;
      }
      if (isSafeRamulusHref(href)) {
        return `<a href="#" data-ramulus-href="${escapeHtmlAttr(href)}">${inner}</a>`;
      }
      const am = CODE_ANCHOR_HREF_RE.exec(href);
      const path = am?.[1];
      const lineStart = am?.[2];
      if (path !== undefined && lineStart !== undefined) {
        const broken = brokenAnchorSet.has(href);
        return `<a href="#" class="kn-anchor-chip${broken ? " is-broken" : ""}" data-kn-anchor-path="${escapeHtmlAttr(path)}" data-kn-anchor-line="${lineStart}">${inner}</a>`;
      }
      if (!/^https?:\/\//i.test(href) && !href.startsWith("#") && /\.md(?:#.*)?$/i.test(href)) {
        return `<a href="#" class="kn-doclink" data-kn-md="${escapeHtmlAttr(href)}">${inner}</a>`;
      }
      return `<a href="${escapeHtmlAttr(href)}" target="_blank" rel="noopener noreferrer">${inner}</a>`;
    },
  );

  let sanitized = DOMPurify.sanitize(withLinks, {
    ADD_ATTR: [
      "target",
      "rel",
      "data-kn-doclink",
      "data-kn-md",
      "data-kn-anchor-path",
      "data-kn-anchor-line",
      "data-kn-thread",
      "data-ramulus-href",
    ],
  });

  sanitized = enhanceRenderedHtml(sanitized, false, null, undefined, entityIndex);

  // Gently highlight open review comment quotes in Spec reading mode.
  for (const thread of comments) {
    if (thread.status !== "open") continue;
    const q = thread.anchor.quote.trim();
    if (q.length < 4 || q.length > 240) continue;
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?![^<]*>)(${escaped})`, "i");
    sanitized = sanitized.replace(
      re,
      `<mark class="kn-comment-mark" data-kn-thread="${escapeHtmlAttr(thread.id)}">$1</mark>`,
    );
  }
  return sanitized;
}

export interface SelectionDraft {
  quote: string;
  lineStart: number;
  lineEnd: number;
  x: number;
  y: number;
}

export function KnowledgeMarkdownView({
  content,
  codeAnchors = [],
  tasks = [],
  taskLinks = [],
  comments = [],
  allowInlineComment = false,
  onJumpCodeAnchor,
  onNavigateDocLink,
  onToggleTask,
  onOpenAgent,
  onSelectThread,
  onRequestComment,
}: {
  content: string;
  codeAnchors?: readonly DocCodeAnchor[];
  tasks?: readonly DocTask[];
  taskLinks?: readonly SpecTaskLink[];
  comments?: readonly SpecCommentThread[];
  allowInlineComment?: boolean;
  onJumpCodeAnchor?: (targetPath: string, line: number) => void;
  onNavigateDocLink?: (target: string) => void;
  onToggleTask?: (taskKey: string, checked: boolean) => void;
  onOpenAgent?: (agentId: string) => void;
  onSelectThread?: (threadId: string) => void;
  onRequestComment?: (sel: { quote: string; lineStart: number; lineEnd: number }) => void;
}) {
  const t = useT();
  const lightbox = useImageLightbox();
  const shellApi = useContext(ShellContext);
  const entityIndex = useScopedRamulusEntityIndex(content);
  const rootRef = useRef<HTMLDivElement>(null);
  const [selectionPill, setSelectionPill] = useState<SelectionDraft | null>(null);

  const interactive = !!onToggleTask && tasks.length > 0 && !comments.some((thread) => thread.status === "open");
  const prose = useMemo(
    () => (interactive ? withoutTrailingChecklist(content, tasks) : content),
    [content, interactive, tasks],
  );
  const segments = useMemo(() => splitMarkdownSegments(prose), [prose]);
  const brokenAnchorSet = useMemo(() => new Set(codeAnchors.filter((a) => a.broken).map((a) => a.raw)), [codeAnchors]);
  const renderedSegments = useMemo(() => {
    let mermaidIdx = 0;
    let humanIdx = 0;
    let mdIdx = 0;
    return segments.map((seg) => {
      if (seg.kind === "mermaid") {
        const key = `m-${mermaidIdx++}`;
        return { kind: "mermaid" as const, key, seg };
      }
      if (seg.kind === "human") {
        const key = `h-${humanIdx++}`;
        return {
          kind: "human" as const,
          key,
          seg,
          html: renderSafeMarkdownHtml(seg.text, brokenAnchorSet, comments, entityIndex),
        };
      }
      const key = `md-${mdIdx++}`;
      return {
        kind: "markdown" as const,
        key,
        seg,
        html: renderSafeMarkdownHtml(seg.text, brokenAnchorSet, comments, entityIndex),
      };
    });
  }, [brokenAnchorSet, comments, entityIndex, segments]);
  const taskLinkMap = useMemo(() => {
    const m = new Map<string, SpecTaskLink>();
    for (const link of taskLinks) m.set(link.taskKey, link);
    return m;
  }, [taskLinks]);

  const handleMouseUp = useCallback(() => {
    if (!allowInlineComment || !onRequestComment) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      setSelectionPill(null);
      return;
    }
    const quote = sel.toString().trim();
    if (quote.length < 3 || !rootRef.current || !rootRef.current.contains(sel.anchorNode)) {
      setSelectionPill(null);
      return;
    }
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    // Estimate source line number from exact quote search in raw markdown.
    const lines = content.split(/\r?\n/);
    const needle = (quote.split(/\r?\n/)[0] ?? "").trim().slice(0, 60);
    let foundLine = 1;
    for (let i = 0; i < lines.length; i++) {
      if (needle && lines[i]?.includes(needle)) {
        foundLine = i + 1;
        break;
      }
    }
    const quoteLineSpan = Math.max(0, quote.split(/\r?\n/).length - 1);
    setSelectionPill({
      quote: quote.slice(0, 500),
      lineStart: foundLine,
      lineEnd: foundLine + quoteLineSpan,
      x: Math.max(80, Math.min(window.innerWidth - 80, rect.left + rect.width / 2)),
      y: Math.max(54, rect.top - 8),
    });
  }, [allowInlineComment, content, onRequestComment]);

  useEffect(() => {
    if (!selectionPill) return;
    const onDown = (ev: globalThis.MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest(".kn-sel-pill")) return;
      setSelectionPill(null);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [selectionPill]);

  const handleProseClick = useCallback(
    (ev: MouseEvent<HTMLDivElement>) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      const ramulusEl = target.closest<HTMLElement>("[data-ramulus-href]");
      if (ramulusEl) {
        ev.preventDefault();
        const href = ramulusEl.getAttribute("data-ramulus-href");
        if (href && shellApi) {
          openRamulusUri(shellApi, href);
        }
        return;
      }
      const anchorEl = target.closest<HTMLElement>("[data-kn-anchor-path]");
      if (anchorEl) {
        ev.preventDefault();
        const p = anchorEl.getAttribute("data-kn-anchor-path");
        const line = Number.parseInt(anchorEl.getAttribute("data-kn-anchor-line") ?? "1", 10) || 1;
        if (p) onJumpCodeAnchor?.(p, line);
        return;
      }
      const docEl = target.closest<HTMLElement>("[data-kn-doclink], [data-kn-md]");
      if (docEl) {
        ev.preventDefault();
        const dst = docEl.getAttribute("data-kn-doclink") ?? docEl.getAttribute("data-kn-md");
        if (dst) onNavigateDocLink?.(dst);
        return;
      }
      const markEl = target.closest<HTMLElement>("[data-kn-thread]");
      if (markEl) {
        const tid = markEl.getAttribute("data-kn-thread");
        if (tid) onSelectThread?.(tid);
      }
    },
    [onJumpCodeAnchor, onNavigateDocLink, onSelectThread, shellApi],
  );

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: delegates text-selection and link/anchor clicks inside prose
    <div ref={rootRef} className="kn-prose-wrap" onMouseUp={handleMouseUp}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: delegates native <a> clicks inside sanitized HTML */}
      <div
        className="kn-prose"
        onClick={handleProseClick}
        onContextMenu={(e) => {
          openEntityChipContextMenu(e, shellApi, null, t);
        }}
      >
        {renderedSegments.map((item) => {
          if (item.kind === "mermaid") {
            return (
              <div key={item.key} className="kn-mermaid-wrap">
                <InlineMermaid
                  code={item.seg.code}
                  onOpenLightbox={(blob, name) => lightbox?.open([{ id: `mermaid-${item.key}-${name}`, name, blob }])}
                />
              </div>
            );
          }
          if (item.kind === "human") {
            return (
              <div key={item.key} className="kn-human-block">
                <div className="kn-human-block-head">
                  <Icon name="lock" cls="xs" />
                  <span>{t("knowledge.humanNote")}</span>
                </div>
                {/* biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized via DOMPurify */}
                <div dangerouslySetInnerHTML={{ __html: item.html }} />
              </div>
            );
          }
          return (
            // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized via DOMPurify
            <div key={item.key} dangerouslySetInnerHTML={{ __html: item.html }} />
          );
        })}
      </div>

      {/* Interactive Tasks overlay card when document contains actionable checklist items */}
      {tasks.length > 0 && onToggleTask ? (
        <div className="kn-card kn-task-card">
          <div className="kn-insp-h">
            <span>{t("spec.wizard.tasksLabel")}</span>
            <span className="num">
              {tasks.filter((x) => x.checked).length} / {tasks.length}
            </span>
          </div>
          <ul style={{ margin: 0, padding: 0 }}>
            {tasks.map((task) => {
              const link = taskLinkMap.get(task.key);
              const linkAgentId = link?.agentId;
              return (
                <li key={`${task.key}-${task.line}`} className={`kn-task-row${task.checked ? " is-done" : ""}`}>
                  <label className="kn-task-label">
                    <input
                      type="checkbox"
                      checked={task.checked}
                      aria-label={task.text}
                      onChange={(ev) => onToggleTask(task.key, ev.target.checked)}
                    />
                    <span className="kn-task-text">{task.text}</span>
                  </label>
                  {linkAgentId && onOpenAgent ? (
                    <button type="button" className="kn-task-link-pill" onClick={() => onOpenAgent(linkAgentId)}>
                      <Icon name="agent" cls="xs" />
                      <span>{t("spec.runs.openAgent")}</span>
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {selectionPill && onRequestComment ? (
        <button
          type="button"
          className="kn-sel-pill"
          style={{ left: selectionPill.x, top: selectionPill.y }}
          onClick={() => {
            onRequestComment({
              quote: selectionPill.quote,
              lineStart: selectionPill.lineStart,
              lineEnd: selectionPill.lineEnd,
            });
            setSelectionPill(null);
            window.getSelection()?.removeAllRanges();
          }}
        >
          <Icon name="comment" cls="xs" />
          <span>{t("spec.comments.add")}</span>
        </button>
      ) : null}
    </div>
  );
}

export function UnifiedDiffView({ files }: { files: readonly UnifiedDiffFile[] }) {
  if (files.length === 0) return null;
  return (
    <div className="kn-diff-list">
      {files.map((f) => {
        const lines = f.patch.split(/\r?\n/);
        return (
          <div key={f.path} className="kn-diff-card">
            <div className="kn-diff-head">
              <span className="ell">{f.path}</span>
              <span className="num">
                <span style={{ color: "var(--brand-accent)" }}>+{f.additions}</span>{" "}
                <span style={{ color: "var(--status-error)" }}>-{f.deletions}</span>
              </span>
            </div>
            <div className="kn-diff-body">
              {(() => {
                const seen = new Map<string, number>();
                return lines.map((line) => {
                  const base = line.slice(0, 64);
                  const occ = (seen.get(base) ?? 0) + 1;
                  seen.set(base, occ);
                  const cls =
                    line.startsWith("+") && !line.startsWith("+++")
                      ? "is-add"
                      : line.startsWith("-") && !line.startsWith("---")
                        ? "is-del"
                        : line.startsWith("@@")
                          ? "is-hunk"
                          : "";
                  return (
                    <div key={`${base}#${occ}`} className={`kn-diff-line ${cls}`}>
                      {line || " "}
                    </div>
                  );
                });
              })()}
            </div>
          </div>
        );
      })}
    </div>
  );
}
