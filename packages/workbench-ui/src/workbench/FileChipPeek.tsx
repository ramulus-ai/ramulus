// Workspace `@file:line` inline chip HoverCard peek.
// Isolated from `HoverPeeks.tsx` so `markdown.tsx` can import it with zero circular dependencies.

import type { FileContent } from "@ramulus/core";
import { memo, useContext, useEffect, useMemo, useState } from "react";
import { useHostStore } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { FileIcon, Icon } from "../icons.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { ShellContext } from "../shell/context.ts";
import { HoverCardCopyBtn, type HoverCardRenderContext, HoverCardShell } from "../ui/HoverCard.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { writeClipboardText } from "./actions.tsx";
import {
  completePreviewText,
  FILE_RESOURCE_STALE_MS,
  fileResourceBytes,
  readFileForView,
} from "./model/file-preload.ts";
import { countLines, lineRange } from "./model/text-excerpt.ts";
import { FileActions, workspaceFileSource } from "./rich/FileActions.tsx";
import { formatImageBytes } from "./rich/image-format.ts";

const FILE_PEEK_RADIUS_LINES = 10;
const FILE_PEEK_DEFAULT_LINES = 26;
const FILE_PEEK_LINE_CHARS = 1000;

function peekLines(text: string, line?: number, endLine?: number) {
  const totalLines = countLines(text);
  const targetStart = line && line > 0 && line <= totalLines ? line : null;
  const targetEnd = targetStart && endLine && endLine >= targetStart ? Math.min(endLine, totalLines) : targetStart;
  const startLine = targetStart ? Math.max(1, targetStart - FILE_PEEK_RADIUS_LINES) : 1;
  const last = Math.min(
    totalLines,
    startLine + FILE_PEEK_DEFAULT_LINES - 1,
    targetEnd ? targetEnd + FILE_PEEK_RADIUS_LINES : FILE_PEEK_DEFAULT_LINES,
  );
  const lines = lineRange(text, startLine, last)
    .split("\n")
    .map((value) =>
      value.length > FILE_PEEK_LINE_CHARS
        ? `${value.slice(0, FILE_PEEK_LINE_CHARS).replace(/[\ud800-\udbff]$/, "")}…`
        : value.replace(/\r$/, ""),
    );
  return { totalLines, startLine, targetStart, targetEnd, lines };
}

export const FileChipHoverPeek = memo(function FileChipHoverPeek({
  path,
  line,
  endLine,
  workspaceId,
  onOpenFile,
  ctx,
}: {
  path: string;
  line?: number | undefined;
  endLine?: number | undefined;
  workspaceId?: string | undefined;
  onOpenFile?: ((path: string, line?: number, opts?: { workspaceId?: string; endLine?: number }) => void) | undefined;
  ctx: HoverCardRenderContext;
}) {
  const host = useHostStore();
  const api = useContext(ShellContext);
  const t = useT();
  const baseName = path.split(/[\\/]/).at(-1) ?? path;
  const resource = useHostResource<FileContent | Blob>(
    host,
    workspaceId ? `file:${workspaceId}:${path}` : null,
    (signal) => readFileForView(host, workspaceId ?? "", path, signal, "source"),
    {
      staleTimeMs: FILE_RESOURCE_STALE_MS,
      enabled: Boolean(workspaceId),
      tags: ["files", `files:${workspaceId}`],
      sizeOf: fileResourceBytes,
    },
  );

  const file = resource.data instanceof Blob ? null : resource.data;
  const slice = useMemo(() => {
    if (!file?.text) return null;
    return peekLines(completePreviewText(file) ?? file.text, line, endLine);
  }, [endLine, line, file]);
  const [hlLines, setHlLines] = useState<{ slice: typeof slice; path: string; html: string[] } | null>(null);
  useEffect(() => {
    if (!slice || slice.lines.length === 0) return;
    let alive = true;
    void import("./preview/source-highlight.ts")
      .then((m) => (alive ? m.highlightLinesToHtml(slice.lines, path) : null))
      .then((html) => {
        if (alive && html) setHlLines({ slice, path, html });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [path, slice]);

  const locLabel = line ? (endLine && endLine !== line ? `L${line}–${endLine}` : `L${line}`) : null;
  const fullRef = locLabel ? `${path}:${line}${endLine && endLine !== line ? `-${endLine}` : ""}` : path;

  return (
    <HoverCardShell
      ctx={ctx}
      icon={<FileIcon name={baseName} />}
      title={baseName}
      subtitle={<span className="mono">{path}</span>}
      badge={locLabel && slice?.targetStart ? <span className="hcard-badge num">{locLabel}</span> : undefined}
      actions={
        <>
          {api && workspaceId && resource.data ? (
            <FileActions source={workspaceFileSource(api, workspaceId, path)} />
          ) : null}
          <HoverCardCopyBtn text={fullRef} label={t("hover.copyPath")} onCopy={(txt) => void writeClipboardText(txt)} />
        </>
      }
      footer={
        <>
          <span className="num">
            {file?.truncated && !file.previewTail
              ? t("file.truncated", { size: formatImageBytes(file.size) })
              : slice
                ? t("hover.fileLinesCount", { n: slice.totalLines })
                : resource.data?.size
                  ? formatImageBytes(resource.data.size)
                  : ""}
          </span>
          {onOpenFile ? (
            <span className="hcard-foot-acts">
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => {
                  ctx.close();
                  onOpenFile(path, line, {
                    ...(workspaceId ? { workspaceId } : {}),
                    ...(endLine ? { endLine } : {}),
                  });
                }}
              >
                <Icon name="externalLink" cls="xs" />
                <span>{t("changes.openFile")}</span>
              </button>
            </span>
          ) : null}
        </>
      }
    >
      {resource.loading && !resource.data ? (
        <div className="hcard-loading">
          <SurfacePending variant="lines" labelKey="hover.loadingPreview" />
        </div>
      ) : resource.error && !resource.data ? (
        <div className="hcard-empty">{resource.error}</div>
      ) : slice ? (
        <div className="hcard-sec">
          <div className="hcard-code-lines">
            {slice.lines.map((txt, idx) => {
              const ln = slice.startLine + idx;
              const isHl =
                slice.targetStart !== null &&
                slice.targetEnd !== null &&
                ln >= slice.targetStart &&
                ln <= slice.targetEnd;
              const html = hlLines?.slice === slice && hlLines.path === path ? hlLines.html[idx] : null;
              return (
                <div key={ln} className={`hcard-code-line${isHl ? " is-hl" : ""}`}>
                  <span className="hcard-code-ln">{ln}</span>
                  {html ? (
                    // biome-ignore lint/security/noDangerouslySetInnerHtml: Lezer highlightLinesToHtml escapes all HTML entities
                    <span className="hcard-code-txt" dangerouslySetInnerHTML={{ __html: html }} />
                  ) : (
                    <span className="hcard-code-txt">{txt || " "}</span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="hcard-empty">{t("hover.binaryOrEmpty")}</div>
      )}
    </HoverCardShell>
  );
});
