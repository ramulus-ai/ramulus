import type { AgentReport, ReportArtifact } from "@ramulus/core";
import { type ReactNode, useCallback, useState } from "react";
import { useVisibleHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon, InlineFileIcon } from "../icons.tsx";
import { type FileOpenTargetOptions, Markdown } from "../markdown.tsx";
import { Collapsible } from "../ui/Collapsible.tsx";
import { withUniqueKeys } from "./model/agent-reports.ts";
import { parsePathWithLocation } from "./rich/workspace-href.ts";

type ReportContent = Pick<AgentReport, "summary" | "findings" | "artifacts" | "nextAction">;

interface ReportBodyProps {
  report: ReportContent;
  agentId: string | null;
  workspaceId: string;
  foldFindings?: boolean;
  children?: ReactNode;
  openFile: (path: string, line?: number, opts?: FileOpenTargetOptions) => void;
  openDiff: (path: string, workspaceId: string) => void;
  openWorkspace?: ((id: string) => void) | undefined;
  onLink?: ((href: string, workspaceId: string) => void) | undefined;
  copy: (text: string) => void;
}

const artifactIcons = {
  file: "file",
  diff: "commit",
  branch: "branch",
  commit: "commit",
  command: "term",
  link: "link",
} as const;

const reportStatuses = {
  done: { tone: "ok", icon: "check" },
  failed: { tone: "err", icon: "x" },
  blocked: { tone: "att", icon: "lock" },
  partial: { tone: "att", icon: "info" },
} as const;

export function AgentReportStatus({ status }: { status: AgentReport["status"] }) {
  const t = useT();
  const { tone, icon } = reportStatuses[status];
  return (
    <span className={`orch-pill is-${tone}`}>
      <Icon name={icon} cls="xs" />
      {t(`orch.report.${status}`)}
    </span>
  );
}

function LocationLabel({ value }: { value: string }) {
  const start = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1;
  const directories = value.slice(0, start).split(/(?<=[/\\])/);
  return (
    <span>
      {withUniqueKeys(directories, (dir) => dir).map(({ key, value: dir }) => (
        <span key={key}>
          {dir}
          <wbr />
        </span>
      ))}
      <strong>
        {value.slice(start)}
        <Icon name="arrowDiag" cls="xs" />
      </strong>
    </span>
  );
}

/** Keep report prose and artifact targets identical in the thread and graph inspector. */
export function AgentReportBody({
  report,
  agentId,
  workspaceId,
  foldFindings = false,
  children,
  openFile,
  openDiff,
  openWorkspace,
  onLink,
  copy,
}: ReportBodyProps) {
  const t = useT();
  const workspaces = useVisibleHostTree((s) => s.workspaces);
  const source = workspaces.find((w) => w.id === workspaceId);
  const { findings, artifacts, nextAction } = report;
  const errorCount = findings.filter((f) => f.severity === "error").length;
  const blockerCount = findings.filter((f) => f.severity === "blocker").length;
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const findingsOpen = expanded ?? errorCount + blockerCount > 0;
  const openReportFile = useCallback(
    (path: string, line?: number, opts?: FileOpenTargetOptions) => openFile(path, line, { workspaceId, ...opts }),
    [openFile, workspaceId],
  );
  const openReportLink = useCallback((href: string) => onLink?.(href, workspaceId), [onLink, workspaceId]);
  const openReportDiff = useCallback((path: string) => openDiff(path, workspaceId), [openDiff, workspaceId]);

  function openLocation(ref: string | undefined) {
    if (!ref) return;
    const { path, location } = parsePathWithLocation(ref);
    const { line, ...options } = location;
    openReportFile(path, line, options);
  }

  function openArtifact({ kind, ref }: ReportArtifact) {
    switch (kind) {
      case "file":
        return openLocation(ref);
      case "diff":
        return openReportDiff(ref);
      case "branch": {
        const target =
          workspaces.find((w) => w.id === ref) ??
          workspaces.find((w) => !w.archived && w.branch === ref && w.projectId === source?.projectId) ??
          workspaces.find((w) => !w.archived && w.branch === ref);
        if (target && openWorkspace) return openWorkspace(target.id);
        return copy(ref);
      }
      case "command":
      case "commit":
        return copy(ref);
      case "link":
        return onLink ? openReportLink(ref) : copy(ref);
    }
  }

  function prose(text: string, cls: string) {
    return (
      <Markdown
        text={text}
        cls={`prose-a orch-report-prose ${cls}`}
        agentId={agentId ?? undefined}
        renderVisualizations
        workspaceId={workspaceId}
        workspacePath={source?.path}
        workspaces={workspaces}
        onOpenFile={openReportFile}
        onOpenDiff={openReportDiff}
        onLink={openReportLink}
        onCopy={copy}
      />
    );
  }

  const list = findings.length ? (
    <ul className="orch-findings">
      {withUniqueKeys(findings, (f) => JSON.stringify(f)).map(({ key, value: f }) => (
        <li key={key} className={`orch-finding is-${f.severity}`}>
          <div className="orch-finding-head">
            {prose(f.title, "orch-finding-title")}
            <span className="orch-sev">{t(`orch.severity.${f.severity}`)}</span>
          </div>
          {f.detail.trim() ? prose(f.detail, "orch-finding-detail") : null}
          {f.location?.trim() ? (
            <button
              type="button"
              className="orch-loc mono"
              aria-label={f.location}
              onClick={() => openLocation(f.location)}
            >
              <InlineFileIcon path={parsePathWithLocation(f.location).path} />
              <LocationLabel value={f.location} />
            </button>
          ) : null}
        </li>
      ))}
    </ul>
  ) : null;

  return (
    <>
      {prose(report.summary, "orch-report-summary")}

      {list && foldFindings ? (
        <div className="orch-findings-wrap">
          <button
            type="button"
            className="orch-fold-btn"
            aria-expanded={findingsOpen}
            onClick={() => setExpanded(!findingsOpen)}
          >
            <Icon name="chev" cls={`chv sm${findingsOpen ? " open" : ""}`} />
            <span>{t("orch.findings", { n: findings.length })}</span>
            {!findingsOpen && blockerCount > 0 ? (
              <span className="orch-sev">
                {t("orch.severity.blocker")} ×{blockerCount}
              </span>
            ) : null}
            {!findingsOpen && errorCount > 0 ? (
              <span className="orch-sev">
                {t("orch.severity.error")} ×{errorCount}
              </span>
            ) : null}
          </button>
          <Collapsible open={findingsOpen}>{list}</Collapsible>
        </div>
      ) : (
        list
      )}

      {artifacts.length ? (
        <div className="orch-artifacts orch-report-artifacts">
          {withUniqueKeys(artifacts, (art) => JSON.stringify(art)).map(({ key, value: art }) => (
            <button
              key={key}
              type="button"
              className="orch-artifact-pill"
              title={
                art.kind === "commit"
                  ? t("changes.commitCopyHash")
                  : art.kind === "command"
                    ? t("approval.copyCommand")
                    : art.ref
              }
              onClick={() => openArtifact(art)}
            >
              {art.kind === "file" ? (
                <InlineFileIcon path={parsePathWithLocation(art.ref).path} />
              ) : (
                <Icon name={artifactIcons[art.kind]} cls="xs" />
              )}
              <span className={/\s/.test(art.label) ? undefined : "orch-artifact-token"}>{art.label}</span>
              {art.kind === "commit" || art.kind === "command" ? <Icon name="copy" cls="xs" /> : null}
            </button>
          ))}
        </div>
      ) : null}

      {nextAction?.trim() || children ? (
        <footer className="orch-report-foot">
          {nextAction?.trim() ? (
            <div className="orch-next">
              <span className="orch-next-label">
                <Icon name="arrowR" cls="xs" />
                {t("orch.nextAction")}
              </span>
              {prose(nextAction, "orch-next-copy")}
            </div>
          ) : null}
          {children}
        </footer>
      ) : null}
    </>
  );
}
