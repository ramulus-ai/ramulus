import { type AgentReport, degradeRamulusMarkup } from "@ramulus/core";
import { textExcerpt } from "./entries.ts";

// The projection is oldest first. A worker may report on several different assignments.
// When an explicit reference hasn't arrived yet, don't present an older handoff as current.
export function indexAssignmentReports(reports: readonly AgentReport[] = []) {
  const byId = new Map<string, AgentReport>();
  const byAssignment = new Map<string, AgentReport>();
  for (const report of reports) {
    byId.set(report.id, report);
    if (report.assignmentId) byAssignment.set(report.assignmentId, report);
  }
  return (assignmentId: string, latestReportId?: string | null) =>
    latestReportId ? byId.get(latestReportId) : byAssignment.get(assignmentId);
}

// Host mirrors the beginning of partial, blocked and failed reports into the assignment reason.
export function isReportReason(reason: string | null | undefined, summary: string | null | undefined): boolean {
  return Boolean(reason && summary && (reason === summary || reason === summary.slice(0, 200)));
}

export function reportPreview(summary: string): string {
  // Preserve line boundaries until the first meaningful line has been selected.
  return textExcerpt(degradeRamulusMarkup(summary, "plain"), false, 200) ?? "";
}

export function withUniqueKeys<T>(items: readonly T[], baseKey: (item: T) => string): Array<{ key: string; value: T }> {
  const seen = new Map<string, number>();
  return items.map((value) => {
    const base = baseKey(value);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { key: count === 1 ? base : `${base}#${count}`, value };
  });
}
