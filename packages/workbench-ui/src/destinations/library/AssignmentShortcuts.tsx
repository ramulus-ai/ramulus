import { newCommandId } from "@ramulus/client";
import type { LibraryEntry, NativeSyncStatus } from "@ramulus/core";
import { useLayoutEffect, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { type MenuItem, useOverlays } from "../../ui/overlays.tsx";
import {
  type AssignmentAction,
  assignmentPlan,
  batchCounts,
  batchLimit,
  describeCounts,
  writeTargetBatch,
} from "./bulk.ts";
import type { useLibraryMutation } from "./shared.tsx";
import type { LibraryAgent } from "./target-catalog.ts";

type Shortcut = { label: string; disabled: boolean; run: () => void };
export type AssignmentShortcuts = (rows: LibraryEntry[], agent?: LibraryAgent, hidden?: number) => Shortcut[];

export function ShortcutButtons({ actions }: { actions: Shortcut[] }) {
  if (!actions.length) return null;
  return (
    <div className="lib-focused-actions">
      {actions.map(({ label, disabled, run }) => (
        <button key={label} type="button" className="btn sm" disabled={disabled} onClick={run}>
          {label}
        </button>
      ))}
    </div>
  );
}

export function shortcutMenu(actions: Shortcut[]): MenuItem[] {
  return actions.map((action, index) => ({ ...action, icon: index ? "x" : "checks" }));
}

export function useAssignmentShortcuts({
  catalog,
  status,
  sharedDir,
  workspaceId,
  scope,
  mutation,
  confirmCalls,
  review,
  changed,
}: {
  catalog: ReadonlyMap<string, LibraryAgent>;
  status: NativeSyncStatus | null | undefined;
  sharedDir: boolean;
  workspaceId: string | null;
  scope: string;
  mutation: Pick<ReturnType<typeof useLibraryMutation>, "locked" | "pendingKeys" | "perform">;
  confirmCalls: (pairs: { entry: LibraryEntry; executor: string }[]) => Promise<boolean>;
  review: (rows: LibraryEntry[], intent: { action: AssignmentAction; targets: string[] }) => void;
  changed: () => void;
}) {
  const t = useT();
  const overlays = useOverlays();
  const [progress, setProgress] = useState("");
  const running = useRef(false);
  const generation = useRef<{ workspaceId: string | null } | null>(null);
  useLayoutEffect(() => {
    generation.current = { workspaceId };
    setProgress("");
    return () => {
      generation.current = null;
    };
  }, [workspaceId]);

  // Keep a filtered selection exact. Never extend a shortcut to hidden rows,
  // to another kind or to operations requiring Hook approval.
  const actions: AssignmentShortcuts = (rows, agent, hidden = 0) => {
    if (!rows.length || rows.some((e) => e.resource.kind !== "skill" && e.resource.kind !== "mcp")) return [];
    const plans = [...(agent ? [agent] : catalog.values())].map((a) => ({
      executor: a.id,
      plan: assignmentPlan(rows, a, workspaceId, status, sharedDir),
    }));
    return (["enable", "disable"] as const).map((action) => {
      const enabled = action === "enable";
      const work = plans.filter(({ plan }) => plan[action].length);
      const total = work.reduce((n, { plan }) => n + plan[action].length, 0);
      const label = t(enabled ? "library.bulk.enableAll" : "library.bulk.disableAll");
      const disabled = !total || mutation.locked || !!mutation.pendingKeys.size || !!progress;
      const run = async () => {
        const current = generation.current;
        if (disabled || running.current || current?.workspaceId !== workspaceId) return;
        const targets = work.map((p) => p.executor);
        // Preserve the detailed review, chunking, stop and retry flow for
        // hidden selections, large lists and Hosts without revision checks.
        if (hidden || rows.length > batchLimit || !status?.supportsBatchEdit) return review(rows, { action, targets });
        running.current = true;
        const counts = batchCounts();
        const revisions = new Map(rows.map((row) => [row.id, row.revision]));
        let done = 0;
        try {
          if (enabled) {
            if (
              !(await confirmCalls(
                work.flatMap(({ executor, plan }) => plan.enable.map((entry) => ({ entry, executor }))),
              ))
            )
              return;
          } else if (
            !(await overlays.confirm({
              title: [label, agent?.name, scope].filter(Boolean).join(" · "),
              body: [t("library.bulk.willChange", { count: total }), t("library.picker.turnOff")].join(" · "),
              ok: label,
            }))
          )
            return;
          // Write along the shorter axis. A single row filtered out of a
          // large list needs one revision-checked assignment, not one per Agent.
          const jobs: { size: number; write: () => Promise<boolean> }[] = [];
          if (status.supportsAssignment && work.length > rows.length && work.length <= 256) {
            const byEntry = new Map<LibraryEntry, string[]>();
            for (const { executor, plan } of work) {
              for (const entry of plan[action]) {
                const ids = byEntry.get(entry) ?? [];
                ids.push(executor);
                byEntry.set(entry, ids);
              }
            }
            for (const [entry, ids] of byEntry) {
              jobs.push({
                size: ids.length,
                write: () =>
                  mutation.perform(
                    {
                      type: "library.assign",
                      commandId: newCommandId(),
                      entryId: entry.id,
                      revision: entry.revision,
                      workspaceId,
                      changes: ids.map((executor) => ({ executor, enabled })),
                    },
                    () => {
                      counts.changed += ids.length;
                    },
                  ),
              });
            }
          } else {
            for (const { executor, plan } of work) {
              const batch = plan[action];
              jobs.push({
                size: batch.length,
                write: () =>
                  writeTargetBatch(mutation.perform, batch, executor, workspaceId, action, counts, revisions),
              });
            }
          }
          for (const job of jobs) {
            if (current !== generation.current) return;
            setProgress(t("library.bulk.progress", { done, total }));
            if (!(await job.write())) {
              overlays.toast(t("library.bulk.partial", { done, left: total - done }), { kind: "err" });
              return;
            }
            done += job.size;
          }
          const shared = !enabled && work.some(({ plan }) => plan.retained.size);
          overlays.toast(
            [describeCounts(t, counts), shared && t("library.delivery.otherSource")].filter(Boolean).join(" · "),
            {
              kind: counts.unknown ? "info" : "ok",
            },
          );
        } finally {
          running.current = false;
          if (current === generation.current) {
            setProgress("");
            if (done) changed();
          }
        }
      };
      return { label, disabled, run: () => void run() };
    });
  };
  return { actions, progress };
}
