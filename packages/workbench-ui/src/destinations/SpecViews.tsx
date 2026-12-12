// Spec Destination: lightweight, non-dogmatic Markdown + structured Changes with inline review comments,
// Planning Boundary Agent revision, Worktree/Suite task dispatch, Delta merge archive, and Global/Project dual-mode.
import "./knowledge/knowledge.css";
import "../styles/pages.css";
import type {
  KnowledgeSource,
  SpecChange,
  SpecCommentKind,
  SpecCommentThread,
  SpecDocumentView,
  SpecStatus,
} from "@ramulus/core";
import { createRef, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { runCommand, useEnsureDeferredSnapshot, useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useFormTier, useShell, useTabHidden } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { type SegmentOption, SidebarEmptyCard, SidebarSegment } from "../shell/SidebarPrimitives.tsx";
import { TreeRow } from "../shell/TreeRow.tsx";
import { useUi } from "../state/ui-store.ts";
import { BottomSheet } from "../ui/BottomSheet.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { KeepAlivePanels } from "../ui/KeepAlivePanels.tsx";
import { type MenuItem, useOverlays } from "../ui/overlays.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { InspectorLoading } from "../workbench/InspectorLoading.tsx";
import { agentKey } from "../workbench/keys.ts";
import { openWorkspaceFile } from "../workbench/model/file-navigation.ts";
import { DestFilter, RightEmpty, Section } from "./common.tsx";
import { openKnowledgeHistoryDialog, openPromoteSourceDialog } from "./knowledge/KnowledgeDialogs.tsx";
import { KnowledgeMarkdownView, UnifiedDiffView } from "./knowledge/KnowledgeMarkdownView.tsx";
import { type KnowledgeScopeFilter, useKnowledgeUi } from "./knowledge/store.ts";
import { useKnowledgeDraft } from "./knowledge/use-knowledge-draft.ts";
import { useKnowledgeResource } from "./knowledge/use-knowledge-resource.ts";
import {
  openArchivePreviewDialog,
  openCreateSpecChangeDialog,
  openSpecDispatchWizard,
  openSpecSourceWizard,
} from "./spec/SpecWizards.tsx";

import { useActiveStrip } from "./use-active-strip.ts";

type SpecSeg = "changes" | "specs" | "archive";
const EMPTY_SOURCES: readonly KnowledgeSource[] = [];
const EMPTY_CHANGES: readonly SpecChange[] = [];
const SPEC_STATUSES: readonly SpecStatus[] = [
  "draft",
  "review",
  "approved",
  "implementing",
  "verifying",
  "archived",
  "abandoned",
];

function statusTone(status: SpecStatus): string {
  if (status === "approved" || status === "verifying") return "is-accent";
  if (status === "review" || status === "implementing") return "is-warn";
  return "";
}

function useCreateChange(onPicked?: () => void) {
  const api = useShell();
  const hostStore = useHostStore();
  const overlays = useOverlays();
  const t = useT();
  const selectSpecChange = useKnowledgeUi((s) => s.selectSpecChange);
  return (sourceId: string) =>
    openCreateSpecChangeDialog({
      sourceId,
      hostStore,
      overlays,
      t,
      onCreated: (id) => {
        const change = hostStore.getState().specChanges?.find((c) => c.id === id);
        api.ui.getState().set((s) => ({ filter: { ...s.filter, spec: "", "spec:seg": change?.segment ?? "changes" } }));
        selectSpecChange(sourceId, id, change?.primaryFile ?? "");
        onPicked?.();
      },
    });
}

function matchesScope(src: KnowledgeSource, scope: KnowledgeScopeFilter) {
  return scope === "all" || (scope === "project") === (src.scope === "project");
}

export function SpecTop({ onPicked }: { onPicked?: () => void } = {}) {
  const api = useShell();
  const hostStore = useHostStore();
  const overlays = useOverlays();
  const t = useT();
  const workspaces = useHostTree((s) => s.workspaces);
  const rawSources = useHostTree((s) => s.knowledgeSources ?? EMPTY_SOURCES);
  const sources = useMemo(() => rawSources.filter((x) => x.domain === "spec"), [rawSources]);
  const seg = (useUi((s) => s.filter["spec:seg"]) ?? "changes") as SpecSeg;
  const scopeFilter = useKnowledgeUi((s) => s.specScopeFilter);
  const setScopeFilter = useKnowledgeUi((s) => s.setSpecScopeFilter);
  const selected = useKnowledgeUi((s) => s.specSourceId);
  const eligible = sources.filter((source) => matchesScope(source, scopeFilter));
  const activeSourceId = (eligible.find((src) => src.id === selected) ?? eligible[0])?.id;
  const createChange = useCreateChange(onPicked);

  const options: SegmentOption<SpecSeg>[] = useMemo(
    () => [
      { id: "changes", label: t("spec.seg.changes") },
      { id: "specs", label: t("spec.seg.specs") },
      { id: "archive", label: t("spec.seg.archive") },
    ],
    [t],
  );

  const openMount = () =>
    openSpecSourceWizard({
      workspaces,
      hostStore,
      overlays,
      t,
    });

  const openNewChange = () => (activeSourceId ? createChange(activeSourceId) : openMount());

  return (
    <>
      <DestFilter dest="spec" label="spec.filter" />
      <fieldset className="kn-sb-scope" aria-label={t("spec.scopeAria")}>
        {(["all", "global", "project"] as const).map((sc: KnowledgeScopeFilter) => (
          <button key={sc} type="button" aria-pressed={scopeFilter === sc} onClick={() => setScopeFilter(sc)}>
            {t(`spec.scope.${sc}`)}
          </button>
        ))}
      </fieldset>
      <SidebarSegment
        ariaLabel={t("spec.kind")}
        value={seg}
        options={options}
        onChange={(k) => api.ui.getState().set((s) => ({ filter: { ...s.filter, "spec:seg": k } }))}
      />
      <div className="kn-sb-actions">
        <button type="button" className="btn primary sm" onClick={openNewChange}>
          <Icon name="plus" cls="xs" />
          <span>{activeSourceId ? t("spec.newChange") : t("spec.newSource")}</span>
        </button>
        {activeSourceId ? (
          <button
            type="button"
            className="ibtn sm"
            title={t("spec.mount")}
            aria-label={t("spec.mount")}
            onClick={openMount}
          >
            <Icon name="folderPlus" cls="sm" />
          </button>
        ) : null}
      </div>
    </>
  );
}

export function SpecBody({ onPicked }: { onPicked?: () => void }) {
  useEnsureDeferredSnapshot(true);
  const hostStore = useHostStore();
  const overlays = useOverlays();
  const t = useT();
  const workspaces = useHostTree((s) => s.workspaces);
  const rawSources = useHostTree((s) => s.knowledgeSources ?? EMPTY_SOURCES);
  const allSources = useMemo(() => rawSources.filter((x) => x.domain === "spec"), [rawSources]);
  const allChanges = useHostTree((s) => s.specChanges ?? EMPTY_CHANGES);
  const q = (useUi((s) => s.filter.spec) ?? "").trim().toLowerCase();
  const seg = (useUi((s) => s.filter["spec:seg"]) ?? "changes") as SpecSeg;
  const scopeFilter = useKnowledgeUi((s) => s.specScopeFilter);
  const activeChangeId = useKnowledgeUi((s) => s.specChangeId);
  const selectSpecChange = useKnowledgeUi((s) => s.selectSpecChange);

  const api = useShell();
  const picked = () => {
    api.ui.getState().set(() => ({ sheet: false }));
    onPicked?.();
  };
  const createChange = useCreateChange(picked);
  const matching = useMemo(() => {
    const bySource = new Map<string, SpecChange[]>();
    for (const change of allChanges) {
      if (change.segment !== seg || (q && ![change.title, change.slug].some((text) => text.toLowerCase().includes(q))))
        continue;
      const group = bySource.get(change.sourceId);
      if (group) group.push(change);
      else bySource.set(change.sourceId, [change]);
    }
    return bySource;
  }, [allChanges, q, seg]);
  const filteredSources = allSources.filter((src) => matchesScope(src, scopeFilter) && (!q || matching.has(src.id)));

  const globalSources = filteredSources.filter((s) => s.scope !== "project");
  const projectSources = filteredSources.filter((s) => s.scope === "project");

  if (allSources.length === 0) {
    return (
      <SidebarEmptyCard
        art="spec"
        title={t("spec.none")}
        hint={t("spec.noneHint")}
        action={{
          label: t("spec.mount"),
          icon: "plus",
          onClick: () => openSpecSourceWizard({ workspaces, hostStore, overlays, t }),
        }}
      />
    );
  }

  const openSourceMenu = (anchor: HTMLElement, src: KnowledgeSource) => {
    const items: MenuItem[] = [
      {
        label: t("spec.newChange"),
        icon: "plus",
        run: () => createChange(src.id),
      },
      {
        label: t("knowledge.history"),
        icon: "history",
        run: () => openKnowledgeHistoryDialog(src, hostStore, overlays, t),
      },
      ...(src.scope !== "project"
        ? [
            {
              label: t("spec.promote"),
              icon: "externalLink" as const,
              run: () => openPromoteSourceDialog(src, workspaces, hostStore, overlays, t),
            },
          ]
        : []),
      {
        label: t("knowledge.reindex"),
        icon: "reload",
        run: () => {
          void runCommand(hostStore, "knowledge.source.reindex", { sourceId: src.id }).then((r) => {
            if (!r.error)
              overlays.toast(t("knowledge.reindexed", { count: r.receipt?.result?.docCount ?? "0" }), { kind: "ok" });
          });
        },
      },
      { sep: true },
      {
        label: t("knowledge.unmount"),
        icon: "trash",
        danger: true,
        run: () => {
          void overlays
            .confirm({
              title: t("knowledge.unmount"),
              body: t("knowledge.unmountConfirm", { label: src.label }),
              ok: t("knowledge.unmount"),
              danger: true,
            })
            .then((ok) => {
              if (ok)
                void runCommand(hostStore, "knowledge.source.unmount", { sourceId: src.id, deleteManagedFiles: false });
            });
        },
      },
    ];
    overlays.menu(anchor, items);
  };

  const renderSourceBlock = (src: KnowledgeSource) => {
    const changes = matching.get(src.id) ?? EMPTY_CHANGES;
    const more = createRef<HTMLButtonElement>();
    return (
      <div key={src.id} style={{ marginBottom: 6 }}>
        <TreeRow
          d={0}
          folder
          leaf
          title={src.label}
          id={
            <span className="sb-ic-badge" aria-hidden="true">
              <Icon name={src.scope === "project" ? "folder" : "globe"} />
            </span>
          }
          meta={String(changes.length)}
          hov={
            <button
              type="button"
              className="ibtn xs"
              ref={more}
              aria-label={`${t("common.more")} · ${src.label}`}
              onClick={(ev) => openSourceMenu(ev.currentTarget, src)}
            >
              <Icon name="more" cls="xs" />
            </button>
          }
          onOpen={() => {
            if (changes[0]) {
              selectSpecChange(src.id, changes[0].id, changes[0].primaryFile);
              picked();
            } else if (more.current) {
              openSourceMenu(more.current, src);
            }
          }}
        />
        {changes.map((ch) => (
          <TreeRow
            key={ch.id}
            d={1}
            leaf
            title={ch.title}
            current={activeChangeId === ch.id}
            id={
              <span className="sb-ic-badge" aria-hidden="true">
                <Icon name={ch.mode === "structured" ? "spec" : "file"} />
              </span>
            }
            signals={
              ch.openCommentCount > 0 ? (
                <span className="kn-sb-badge is-warn" title={t("spec.tab.comments")}>
                  <Icon name="comment" cls="xs" />
                  {ch.openCommentCount}
                </span>
              ) : undefined
            }
            meta={ch.taskTotal > 0 ? `${ch.taskDone}/${ch.taskTotal}` : t(`spec.mode.${ch.mode}`)}
            onOpen={() => {
              selectSpecChange(src.id, ch.id, ch.primaryFile);
              picked();
            }}
          />
        ))}
      </div>
    );
  };

  return (
    <div style={{ paddingBottom: 16 }}>
      {!filteredSources.length ? (
        <div className="kn-no-matches" role="status">
          <span>{t("sidebar.noMatch", { q: q || t(`spec.scope.${scopeFilter}`) })}</span>
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              api.ui.getState().set((s) => ({ filter: { ...s.filter, spec: "" } }));
              useKnowledgeUi.getState().setSpecScopeFilter("all");
            }}
          >
            {t("sidebar.clearFilter")}
          </button>
        </div>
      ) : null}
      {globalSources.length > 0 ? (
        <Section title={t("spec.scope.global")} n={globalSources.length}>
          {globalSources.map(renderSourceBlock)}
        </Section>
      ) : null}
      {projectSources.length > 0 ? (
        <Section title={t("spec.scope.project")} n={projectSources.length}>
          {projectSources.map(renderSourceBlock)}
        </Section>
      ) : null}
    </div>
  );
}

// Multiple capability deltas often share the name spec.md. Keep enough of
// each path to distinguish them, without repeating the change directory.
function specFileLabels(files: SpecChange["files"]) {
  const counts = new Map<string, number>();
  const paths = files.map(({ relPath }) => relPath.split("/"));
  for (const parts of paths) {
    for (let i = parts.length - 1; i >= 0; i--) {
      const suffix = parts.slice(i).join("/");
      counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
    }
  }
  return paths.map((parts) => {
    let i = parts.length - 1;
    while (i > 0 && counts.get(parts.slice(i).join("/")) !== 1) i--;
    return parts.slice(i).join("/");
  });
}

function specDocKey(sourceId: string, path: string, workingCopy: string | null) {
  return `spec:doc:${JSON.stringify([sourceId, path, workingCopy])}`;
}

function docSize(doc: SpecDocumentView) {
  return doc.content.length * 2;
}

function useActiveSpecData(readDoc = true) {
  const hostStore = useHostStore();
  const rawSources = useHostTree((s) => s.knowledgeSources ?? EMPTY_SOURCES);
  const sources = useMemo(() => rawSources.filter((x) => x.domain === "spec"), [rawSources]);
  const changes = useHostTree((s) => s.specChanges ?? EMPTY_CHANGES);
  const specChangeId = useKnowledgeUi((s) => s.specChangeId);
  const specSourceId = useKnowledgeUi((s) => s.specSourceId);
  const specRelPath = useKnowledgeUi((s) => s.specRelPath);
  const workingCopyId = useKnowledgeUi((s) => s.specWorkingCopyId);
  const selectSpecChange = useKnowledgeUi((s) => s.selectSpecChange);

  const activeChange: SpecChange | null = useMemo(() => {
    if (specChangeId) {
      const hit = changes.find((c) => c.id === specChangeId);
      if (hit) return hit;
    }
    return changes[0] ?? null;
  }, [changes, specChangeId]);

  const activeSource: KnowledgeSource | null = useMemo(() => {
    if (activeChange) return sources.find((source) => source.id === activeChange.sourceId) ?? null;
    return sources.find((source) => source.id === specSourceId) ?? sources[0] ?? null;
  }, [activeChange, sources, specSourceId]);

  const relPath =
    specChangeId === activeChange?.id && specRelPath && activeChange.files.some((f) => f.relPath === specRelPath)
      ? specRelPath
      : (activeChange?.primaryFile ?? null);

  // Auto-select first change when available so the stage is immediately welcoming.
  useEffect(() => {
    // A newly created change can be selected before its Host event arrives.
    if (activeChange && specChangeId !== activeChange.id && specRelPath !== "") {
      selectSpecChange(activeChange.sourceId, activeChange.id, activeChange.primaryFile);
    }
  }, [activeChange, selectSpecChange, specChangeId, specRelPath]);

  const {
    data: doc,
    loading: docLoading,
    refreshing: docRefreshing,
    identity: docIdentity,
    identityFor,
    error: docError,
    refresh: retryDoc,
  } = useKnowledgeResource(
    hostStore,
    readDoc && activeSource && activeChange && relPath
      ? {
          ownerId: activeSource.id,
          key: specDocKey(activeSource.id, relPath, workingCopyId),
          tags: [`specChange:${activeChange.id}`, `knowledgeSource:${activeChange.sourceId}`],
          sizeOf: docSize,
          fetch: (client, signal) =>
            client.specDoc(activeSource.id, relPath, { workingCopyWorkspaceId: workingCopyId, signal }),
        }
      : null,
  );
  const activeChangeId = activeChange?.id;
  const refresh = useCallback(() => {
    if (activeChangeId) hostStore.resources.invalidate(`specChange:${activeChangeId}`, { exact: true });
  }, [activeChangeId, hostStore]);

  return {
    activeSource,
    activeChange,
    relPath,
    doc,
    docLoading,
    docRefreshing,
    docIdentity,
    identityFor,
    docError,
    retryDoc,
    refresh,
  };
}

interface SpecInlineCommentFormProps {
  quote: string;
  onSubmitComment: (body: string, kind: SpecCommentKind) => Promise<boolean>;
  onClose: () => void;
}

function SpecInlineCommentForm({ quote, onSubmitComment, onClose }: SpecInlineCommentFormProps) {
  const t = useT();
  const [body, setBody] = useState("");
  const [kind, setKind] = useState<SpecCommentKind>("change_request");
  const [busy, setBusy] = useState(false);

  return (
    <form
      onSubmit={async (ev) => {
        ev.preventDefault();
        if (!body.trim() || busy) return;
        setBusy(true);
        try {
          const ok = await onSubmitComment(body.trim(), kind);
          if (ok) onClose();
        } finally {
          setBusy(false);
        }
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div className="kn-comment-quote">“{quote}”</div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {(["change_request", "question", "note"] as const).map((k) => (
            <button
              key={k}
              type="button"
              className={`kn-pill${kind === k ? " is-accent" : ""}`}
              onClick={() => setKind(k)}
            >
              {t(`spec.comments.kind.${k}`)}
            </button>
          ))}
        </div>
        <textarea
          className="kn-ask-ta"
          placeholder={t("spec.comments.placeholder")}
          value={body}
          onChange={(e) => setBody(e.target.value)}
        />
      </div>
      <div className="dlg-f wiz-f">
        <span className="sp" />
        <button type="button" className="btn ghost" onClick={onClose}>
          {t("common.cancel")}
        </button>
        <button type="submit" className="btn primary" disabled={busy || !body.trim()}>
          {t("spec.comments.add")}
        </button>
      </div>
    </form>
  );
}

export function SpecStage() {
  useEnsureDeferredSnapshot(true);
  const api = useShell();
  const tier = useFormTier();
  const hostStore = useHostStore();
  const overlays = useOverlays();
  const t = useT();
  const workspaces = useHostTree((s) => s.workspaces);
  const executors = useHostTree((s) => s.executors);
  const createChange = useCreateChange();
  const viewMode = useKnowledgeUi((s) => s.specViewMode);
  const setViewMode = useKnowledgeUi((s) => s.setSpecViewMode);
  const selectSpecFile = useKnowledgeUi((s) => s.selectSpecFile);
  const workingCopyId = useKnowledgeUi((s) => s.specWorkingCopyId);
  const setWorkingCopy = useKnowledgeUi((s) => s.setSpecWorkingCopy);
  const setActiveThread = useKnowledgeUi((s) => s.setSpecActiveThread);

  const {
    activeSource,
    activeChange,
    relPath,
    doc,
    docRefreshing,
    docIdentity,
    identityFor,
    docError,
    retryDoc,
    refresh,
  } = useActiveSpecData();
  const [treeOpen, setTreeOpen] = useState(false);
  const draft = useKnowledgeDraft(docIdentity, doc);
  const [saving, setSaving] = useState(false);
  const diff = useKnowledgeResource(
    hostStore,
    viewMode === "diff" && activeChange
      ? {
          ownerId: activeChange.id,
          key: `spec:preview:${activeChange.id}`,
          tags: [`specChange:${activeChange.id}`, `knowledgeSource:${activeChange.sourceId}`],
          persist: false,
          fetch: (client, signal) => client.specArchivePreview(activeChange.id, signal),
        }
      : null,
  );
  const diffFiles = diff.data?.deltaMerges ?? [];
  const [revising, setRevising] = useState(false);
  const statusBtnRef = useRef<HTMLButtonElement>(null);
  const wcBtnRef = useRef<HTMLButtonElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);

  const strip = useActiveStrip(relPath);
  const fileLabels = useMemo(() => specFileLabels(activeChange?.files ?? []), [activeChange?.files]);
  const hidden = useTabHidden();
  useEffect(() => {
    if (hidden || tier !== "mobile") setTreeOpen(false);
  }, [hidden, tier]);

  const saveDoc = useCallback(async () => {
    if (!activeSource || !relPath || !doc || !draft.dirty || saving) return;
    setSaving(true);
    try {
      const res = await runCommand(hostStore, "spec.doc.save", {
        sourceId: activeSource.id,
        relPath,
        content: draft.text,
        expectedDigest: draft.digest,
        workingCopyWorkspaceId: workingCopyId,
      });
      if (res.error) {
        overlays.toast(res.error, { kind: "err" });
        return;
      }
      draft.saved();
      overlays.toast(t("spec.saved"), { kind: "ok" });
      refresh();
    } finally {
      setSaving(false);
    }
  }, [activeSource, doc, draft, hostStore, overlays, refresh, relPath, saving, t, workingCopyId]);

  const handleToggleTask = useCallback(
    async (taskKey: string, checked: boolean) => {
      if (!activeChange) return;
      const res = await runCommand(hostStore, "spec.task.toggle", {
        changeId: activeChange.id,
        taskKey,
        checked,
      });
      if (res.error) overlays.toast(res.error, { kind: "err" });
      else refresh();
    },
    [activeChange, hostStore, overlays, refresh],
  );

  const handleReviseWithAgent = useCallback(async () => {
    if (!activeChange || revising) return;
    setRevising(true);
    try {
      const res = await runCommand(hostStore, "spec.reviseWithAgent", {
        changeId: activeChange.id,
        relPath: relPath ?? undefined,
        instruction: "Review and address open comments cleanly.",
      });
      if (res.error) {
        overlays.toast(res.error, { kind: "err" });
        return;
      }
      if (res.receipt?.result?.agentId) {
        api.openTab(agentKey(res.receipt.result.agentId), { dest: "workbench" });
      }
    } finally {
      setRevising(false);
    }
  }, [activeChange, api, hostStore, overlays, relPath, revising]);

  const handleRequestComment = useCallback(
    (sel: { quote: string; lineStart: number; lineEnd: number }) => {
      if (!activeSource || !relPath) return;
      overlays.dialog(
        (close) => (
          <SpecInlineCommentForm
            quote={sel.quote}
            onClose={close}
            onSubmitComment={async (body, kind) => {
              const res = await runCommand(hostStore, "spec.comment.add", {
                sourceId: activeSource.id,
                relPath,
                changeId: activeChange?.id ?? null,
                kind,
                anchor: {
                  lineStart: sel.lineStart,
                  lineEnd: sel.lineEnd,
                  quote: sel.quote,
                  prefix: "",
                  suffix: "",
                },
                body,
              });
              if (res.error) {
                overlays.toast(res.error, { kind: "err" });
                return false;
              }
              api.setRtab("comments");
              api.setRight(true);
              refresh();
              return true;
            }}
          />
        ),
        {
          title: t("spec.comments.add"),
          cls: "wiz",
        },
      );
    },
    [activeChange?.id, activeSource, api, hostStore, overlays, refresh, relPath, t],
  );

  const handleJumpAnchor = useCallback(
    (targetPath: string, line: number) => {
      const wsId =
        activeChange?.linkedWorkspaceId ?? activeSource?.workspaceId ?? workspaces.find((w) => !w.archived)?.id;
      if (!wsId) return;
      openWorkspaceFile(api, { workspaceId: wsId, path: targetPath, line, beside: true });
    },
    [activeChange?.linkedWorkspaceId, activeSource?.workspaceId, api, workspaces],
  );

  const openDirectory = () => {
    triggerHaptic(api.platform, api.ui, "selection");
    setTreeOpen(true);
  };
  const closeDirectory = () => setTreeOpen(false);
  const directory =
    !hidden && tier === "mobile" && typeof document !== "undefined"
      ? createPortal(
          <BottomSheet
            open={treeOpen}
            initialDetent="full"
            onClose={() => setTreeOpen(false)}
            ariaLabel={t("dest.sections")}
            closeLabel={t("common.close")}
            header={
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%" }}>
                <strong>{t("rail.spec")}</strong>
                <button
                  type="button"
                  className="ibtn sm"
                  aria-label={t("common.close")}
                  onClick={() => setTreeOpen(false)}
                >
                  <Icon name="x" cls="sm" />
                </button>
              </div>
            }
            onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
          >
            <div className="sb mob-sb-sheet">
              <div className="sb-top">
                <SpecTop onPicked={closeDirectory} />
              </div>
              <div className="sbb" data-tree="true">
                <SpecBody onPicked={() => setTreeOpen(false)} />
              </div>
            </div>
          </BottomSheet>,
          document.body,
        )
      : null;

  if (!activeSource || !activeChange) {
    return (
      <div className="kn-stage">
        {directory}
        <div className="kn-empty">
          <EmptyState
            scene="spec"
            title={t("spec.emptyTitle")}
            body={activeSource ? activeSource.label : t("spec.emptyBody")}
            actions={
              <>
                {activeSource && tier === "mobile" ? (
                  <button type="button" className="btn" onClick={openDirectory}>
                    <Icon name="folder" cls="sm" />
                    {t("dest.sections")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn primary"
                  onClick={() =>
                    activeSource
                      ? createChange(activeSource.id)
                      : openSpecSourceWizard({ workspaces, hostStore, overlays, t })
                  }
                >
                  <Icon name="plus" cls="sm" />
                  <span>{activeSource ? t("spec.newChange") : t("spec.mount")}</span>
                </button>
              </>
            }
          />
        </div>
      </div>
    );
  }

  const openStatusMenu = () => {
    if (!statusBtnRef.current) return;
    overlays.menu(
      statusBtnRef.current,
      SPEC_STATUSES.map((st) => ({
        label: t(`spec.status.${st}`),
        checked: activeChange.status === st,
        run: () => {
          void runCommand(hostStore, "spec.change.updateStatus", { changeId: activeChange.id, status: st }).then(
            (r) => {
              if (r.error) overlays.toast(r.error, { kind: "err" });
            },
          );
        },
      })),
    );
  };

  const openWorkingCopyMenu = () => {
    if (!wcBtnRef.current || !doc) return;
    overlays.menu(
      wcBtnRef.current,
      doc.availableWorkingCopies.map((wc) => ({
        label: wc.name,
        ...(wc.branch ? { sub: wc.branch } : {}),
        checked: (workingCopyId ?? doc.workingCopyWorkspaceId) === wc.workspaceId,
        run: () => setWorkingCopy(wc.workspaceId),
      })),
    );
  };

  const openOverflowMenu = () => {
    if (!moreBtnRef.current) return;
    const items: MenuItem[] = [
      {
        label: t("spec.reviseWithAgent"),
        icon: "shield",
        disabled: revising,
        run: () => void handleReviseWithAgent(),
      },
      { sep: true },
      ...(activeChange.mode !== "structured"
        ? [
            {
              label: t("spec.upgradeStructured"),
              icon: "spec" as const,
              run: () => {
                void runCommand(hostStore, "spec.change.upgradeMode", {
                  changeId: activeChange.id,
                  targetMode: "structured",
                }).then((r) => {
                  if (r.error) overlays.toast(r.error, { kind: "err" });
                  else refresh();
                });
              },
            },
          ]
        : []),
      {
        label: t("spec.archive"),
        icon: "archive",
        run: () => openArchivePreviewDialog({ change: activeChange, hostStore, overlays, t, onArchived: refresh }),
      },
      {
        label: t("knowledge.history"),
        icon: "history",
        run: () => openKnowledgeHistoryDialog(activeSource, hostStore, overlays, t),
      },
      ...(activeSource.scope !== "project"
        ? [
            {
              label: t("spec.promote"),
              icon: "externalLink" as const,
              run: () => openPromoteSourceDialog(activeSource, workspaces, hostStore, overlays, t),
            },
          ]
        : []),
    ];
    overlays.menu(moreBtnRef.current, items);
  };

  const activeWc = doc?.availableWorkingCopies.find(
    (w) => w.workspaceId === (workingCopyId ?? doc.workingCopyWorkspaceId),
  );

  return (
    <div className="kn-stage">
      {directory}
      <header className="kn-header">
        <div className="kn-header-l">
          <h1 className="kn-title" title={activeChange.title}>
            {tier === "mobile" ? (
              <button
                type="button"
                className="kn-directory"
                aria-haspopup="dialog"
                aria-expanded={treeOpen}
                aria-label={`${t("dest.sections")} · ${activeChange.title}`}
                onClick={openDirectory}
              >
                <Icon name="folderOpen" cls="sm" />
                <span className="ell">{activeChange.title}</span>
                <Icon name="down" cls="xs" />
              </button>
            ) : (
              activeChange.title
            )}
          </h1>
          {draft.dirty && activeChange.files.length <= 1 ? (
            <span className="unsaved" title={t("file.unsaved")} role="img" aria-label={t("file.unsaved")} />
          ) : null}
          <button
            ref={statusBtnRef}
            type="button"
            className={`kn-pill ${statusTone(activeChange.status)}`}
            onClick={openStatusMenu}
          >
            <span>{t(`spec.status.${activeChange.status}`)}</span>
            <Icon name="down" cls="xs" />
          </button>
          {doc && doc.availableWorkingCopies.length > 1 ? (
            <button
              ref={wcBtnRef}
              type="button"
              className="kn-pill kn-wc"
              title={activeWc?.name}
              onClick={openWorkingCopyMenu}
            >
              <Icon name="branch" cls="xs" />
              <span>{activeWc?.name ?? t("spec.workingCopy")}</span>
            </button>
          ) : null}
        </div>
        <div className="kn-header-r">
          <div className="kn-header-actions">
            <fieldset className="kn-seg" aria-label={t("spec.viewModeAria")}>
              {(["read", "source", "diff"] as const).map((m) => (
                <button key={m} type="button" aria-pressed={viewMode === m} onClick={() => setViewMode(m)}>
                  {t(`spec.view.${m}`)}
                </button>
              ))}
            </fieldset>
            {draft.dirty || saving ? (
              <button
                type="button"
                className="btn primary sm kn-save"
                disabled={!doc || !draft.dirty || saving}
                onClick={() => void saveDoc()}
              >
                <Icon name="check" cls="xs" />
                <span>{t("spec.save")}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="btn primary sm kn-dispatch"
              title={t("spec.approveImplement")}
              aria-label={t("spec.approveImplement")}
              disabled={!doc || saving}
              onClick={() =>
                openSpecDispatchWizard({
                  change: activeChange,
                  tasks: doc?.tasks ?? [],
                  executors,
                  hostStore,
                  overlays,
                  t,
                  onOpenAgent: (aid) => api.openTab(agentKey(aid), { dest: "workbench" }),
                })
              }
            >
              <Icon name="play" cls="xs" />
              <span>{t("spec.approveImplement")}</span>
            </button>
          </div>
          <button
            ref={moreBtnRef}
            type="button"
            className="ibtn sm"
            aria-label={t("common.more")}
            onClick={openOverflowMenu}
          >
            <Icon name="more" cls="sm" />
          </button>
        </div>
      </header>

      {activeChange.files.length > 1 ? (
        <div ref={strip} className="kn-file-strip" role="tablist" aria-label={t("spec.tab.files")}>
          {activeChange.files.map((f, index) => (
            <button
              key={f.relPath}
              type="button"
              role="tab"
              title={`${f.title} · ${f.relPath}`}
              aria-selected={relPath === f.relPath}
              tabIndex={relPath === f.relPath ? 0 : -1}
              onKeyDown={(event) => {
                const tabs = Array.from(strip.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []);
                const i = tabs.indexOf(event.currentTarget);
                const next =
                  event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? tabs.length - 1
                      : event.key === "ArrowRight"
                        ? (i + 1) % tabs.length
                        : event.key === "ArrowLeft"
                          ? (i + tabs.length - 1) % tabs.length
                          : null;
                if (next === null) return;
                event.preventDefault();
                tabs[next]?.focus();
                tabs[next]?.click();
              }}
              aria-current={relPath === f.relPath ? "true" : undefined}
              className="kn-file-chip"
              onClick={() => selectSpecFile(f.relPath)}
            >
              <Icon name="file" cls="xs" />
              <span className="ell">{fileLabels[index] || f.title}</span>
              {draft.hasDraft(identityFor(specDocKey(activeSource.id, f.relPath, workingCopyId))) ? (
                <span className="unsaved" title={t("file.unsaved")} role="img" aria-label={t("file.unsaved")} />
              ) : null}
              {f.openComments > 0 ? <span className="kn-sb-badge is-warn">{f.openComments}</span> : null}
            </button>
          ))}
        </div>
      ) : null}

      {docError && viewMode !== "diff" ? (
        <div role="alert" className="kn-banner is-err">
          <span>{docError}</span>
          <button type="button" className="btn sm" onClick={() => void retryDoc()}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}
      <KeepAlivePanels
        activeKey={viewMode}
        order={["read", "source", "diff"] as const}
        motion="horizontal"
        className="kn-views"
        entries={[
          {
            key: "read",
            render: () => (
              <div key={docIdentity} className="kn-scroll">
                {docRefreshing ? <div className="swr-bar" aria-hidden="true" /> : null}
                {doc ? (
                  <KnowledgeMarkdownView
                    content={doc.content}
                    codeAnchors={doc.codeAnchors}
                    tasks={doc.tasks}
                    taskLinks={doc.taskLinks}
                    comments={doc.comments}
                    allowInlineComment
                    onJumpCodeAnchor={handleJumpAnchor}
                    onToggleTask={(k, checked) => void handleToggleTask(k, checked)}
                    onOpenAgent={(aid) => api.openTab(agentKey(aid), { dest: "workbench" })}
                    onSelectThread={(tid) => {
                      setActiveThread(tid);
                      api.setRtab("comments");
                      api.setRight(true);
                    }}
                    onRequestComment={handleRequestComment}
                  />
                ) : docError ? null : (
                  <InspectorLoading label={t("file.loading")} />
                )}
              </div>
            ),
          },
          {
            key: "source",
            render: () => (
              <div className="kn-editor-wrap">
                <textarea
                  key={docIdentity}
                  className="kn-editor-ta"
                  aria-label={relPath ?? activeChange.title}
                  value={draft.text}
                  readOnly={saving || !doc}
                  onChange={(e) => draft.edit(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                      e.preventDefault();
                      void saveDoc();
                    }
                  }}
                />
              </div>
            ),
          },
          {
            key: "diff",
            render: () => (
              <div className="kn-scroll">
                {diff.error ? (
                  <div role="alert" className="kn-banner is-err">
                    <span>{diff.error}</span>
                    <button type="button" className="btn sm" onClick={() => void diff.refresh()}>
                      {t("common.retry")}
                    </button>
                  </div>
                ) : !diff.data ? (
                  <InspectorLoading label={t("file.loading")} />
                ) : diffFiles.length > 0 ? (
                  <UnifiedDiffView files={diffFiles} />
                ) : (
                  <div style={{ color: "var(--secondary)", fontSize: "var(--text-nav)" }}>
                    {t("spec.archiveNoDeltas")}
                  </div>
                )}
              </div>
            ),
          },
        ]}
      />
    </div>
  );
}

function CommentThreadCard({
  thread,
  focused,
  onReply,
  onResolve,
}: {
  thread: SpecCommentThread;
  focused: boolean;
  onReply: (threadId: string, body: string) => Promise<boolean>;
  onResolve: (threadId: string, resolved: boolean) => Promise<void>;
}) {
  const t = useT();
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);

  return (
    <div
      className="kn-card"
      style={focused ? { borderColor: "var(--brand-accent)", boxShadow: "var(--focus-glow)" } : undefined}
    >
      <div className="kn-comment-meta">
        <span
          className={`kn-sb-badge ${thread.status === "open" ? "is-warn" : thread.status === "orphaned" ? "is-err" : "is-accent"}`}
        >
          {thread.status === "resolved"
            ? t("spec.comments.resolved")
            : thread.status === "orphaned"
              ? t("spec.comments.orphaned")
              : t(`spec.comments.kind.${thread.kind}`)}
        </span>
        <span className="mono">L{thread.anchor.lineStart}</span>
      </div>
      <div className="kn-comment-quote">“{thread.anchor.quote}”</div>
      {thread.messages.map((m) => (
        <div key={m.id} className="kn-comment-msg">
          <strong>{m.authorLabel}: </strong>
          <span>{m.body}</span>
        </div>
      ))}
      <form
        className="kn-reply-row"
        onSubmit={(e) => {
          e.preventDefault();
          if (!reply.trim() || busy) return;
          setBusy(true);
          void onReply(thread.id, reply.trim())
            .then((ok) => {
              if (ok) setReply("");
            })
            .finally(() => setBusy(false));
        }}
      >
        <input
          value={reply}
          readOnly={busy}
          placeholder={t("spec.comments.replyPlaceholder")}
          onChange={(e) => setReply(e.target.value)}
        />
        {reply.trim() ? (
          <button type="submit" className="btn primary sm" disabled={busy}>
            {t("common.send")}
          </button>
        ) : null}
        <button
          type="button"
          className="btn ghost sm"
          disabled={busy}
          onClick={() => void onResolve(thread.id, thread.status !== "resolved")}
        >
          {thread.status === "resolved" ? t("spec.comments.reopen") : t("spec.comments.resolve")}
        </button>
      </form>
    </div>
  );
}

const SPEC_RIGHT_TAB_ORDER = ["files", "comments", "runs"] as const;

export function SpecRight({ tab, visible = true }: { tab: string; visible?: boolean | undefined }) {
  const api = useShell();
  const hostStore = useHostStore();
  const overlays = useOverlays();
  const t = useT();
  const agents = useHostTree((s) => s.agents);
  const selectSpecFile = useKnowledgeUi((s) => s.selectSpecFile);
  const activeThreadId = useKnowledgeUi((s) => s.specActiveThreadId);
  const activeRightTab = (
    SPEC_RIGHT_TAB_ORDER.includes(tab as (typeof SPEC_RIGHT_TAB_ORDER)[number]) ? tab : "files"
  ) as (typeof SPEC_RIGHT_TAB_ORDER)[number];
  const { activeSource, activeChange, relPath, doc, docLoading, refresh } = useActiveSpecData(
    activeRightTab !== "files",
  );
  const validation = useKnowledgeResource(
    hostStore,
    activeRightTab === "files" && activeChange
      ? {
          ownerId: activeChange.id,
          key: `spec:validation:${activeChange.id}`,
          tags: [`specChange:${activeChange.id}`, `knowledgeSource:${activeChange.sourceId}`],
          persist: false,
          fetch: (client, signal) => client.specValidate(activeChange.id, signal),
        }
      : null,
  );
  const showValidationLoading = useDelayedPending(!validation.data && !validation.error && validation.loading, 150);

  if (!activeSource || !activeChange) {
    return <RightEmpty scene="spec-files" title={t("spec.rightEmptyTitle")} text={t("spec.rightEmpty")} />;
  }

  const validationIssues = (() => {
    if (!validation.data) return [];
    const seen = new Map<string, number>();
    return validation.data.issues.map((iss) => {
      const base = `${iss.severity}:${iss.code}:${iss.relPath ?? ""}:${iss.line ?? ""}:${iss.message}`;
      const occ = (seen.get(base) ?? 0) + 1;
      seen.set(base, occ);
      return { key: `${base}#${occ}`, issue: iss };
    });
  })();
  const threads = doc?.comments ?? [];
  const openCount = threads.filter((x) => x.status === "open").length;
  const linkedAgents = activeChange.linkedAgentIds
    .map((id) => agents.find((a) => a.id === id))
    .filter((a): a is NonNullable<typeof a> => Boolean(a));
  const taskLinks = doc?.taskLinks ?? [];

  return (
    <KeepAlivePanels
      activeKey={activeRightTab}
      order={SPEC_RIGHT_TAB_ORDER}
      motion="horizontal"
      visible={visible}
      className="rb-pane-stack"
      entries={[
        {
          key: "files",
          render: () => (
            <div className="kn-insp">
              <div className="kn-insp-sec">
                <div className="kn-insp-h">
                  <span>{t("spec.tab.files")}</span>
                  <span className="num">{activeChange.files.length}</span>
                </div>
                {activeChange.files.map((f) => (
                  <button
                    key={f.relPath}
                    type="button"
                    className="kn-insp-row"
                    aria-current={relPath === f.relPath ? "true" : undefined}
                    onClick={() => selectSpecFile(f.relPath)}
                  >
                    <Icon name="file" cls="xs" />
                    <span className="ell">{f.title}</span>
                    <span className="kn-insp-row-meta">
                      {f.openComments > 0 ? <span className="kn-sb-badge is-warn">{f.openComments}</span> : f.role}
                    </span>
                  </button>
                ))}
              </div>
              <div className="kn-insp-sec">
                <div className="kn-insp-h">
                  <span>{t("spec.lint.title")}</span>
                </div>
                {!validation.data ? (
                  validation.error ? (
                    <div className="kn-card">{validation.error}</div>
                  ) : showValidationLoading ? (
                    <div className="kn-card" aria-busy="true">
                      {t("file.loading")}
                    </div>
                  ) : null
                ) : validationIssues.length === 0 ? (
                  <div className="kn-card" style={{ color: "var(--secondary)" }}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <Icon name="check" cls="xs" />
                      {t("spec.lint.clean")}
                    </span>
                  </div>
                ) : (
                  validationIssues.map(({ key, issue: iss }) => (
                    <div key={key} className="kn-card">
                      <span className={`kn-sb-badge ${iss.severity === "warning" ? "is-warn" : ""}`}>{iss.code}</span>
                      <span>{iss.message}</span>
                    </div>
                  ))
                )}
              </div>
            </div>
          ),
        },
        {
          key: "comments",
          render: () => (
            <div className="kn-insp">
              {openCount > 0 ? (
                <button
                  type="button"
                  className="btn primary sm"
                  onClick={() => {
                    void runCommand(hostStore, "spec.reviseWithAgent", {
                      changeId: activeChange.id,
                      relPath: relPath ?? undefined,
                      instruction: "Address open inline review comments.",
                    }).then((r) => {
                      if (r.error) overlays.toast(r.error, { kind: "err" });
                      else if (r.receipt?.result?.agentId)
                        api.openTab(agentKey(r.receipt.result.agentId), { dest: "workbench" });
                    });
                  }}
                >
                  <Icon name="shield" cls="xs" />
                  <span>{t("spec.comments.sendToAgent", { count: openCount })}</span>
                </button>
              ) : null}
              {threads.length === 0 ? (
                docLoading && !doc ? (
                  <InspectorLoading label={t("file.loading")} />
                ) : (
                  <div className="kn-card" style={{ color: "var(--secondary)" }}>
                    {t("spec.comments.empty")}
                  </div>
                )
              ) : (
                threads.map((th) => (
                  <CommentThreadCard
                    key={th.id}
                    thread={th}
                    focused={activeThreadId === th.id}
                    onReply={async (threadId, body) => {
                      const res = await runCommand(hostStore, "spec.comment.reply", {
                        threadId,
                        body,
                        resolve: false,
                      });
                      if (res.error) overlays.toast(res.error, { kind: "err" });
                      else refresh();
                      return !res.error;
                    }}
                    onResolve={async (threadId, resolved) => {
                      const res = await runCommand(hostStore, "spec.comment.resolve", { threadId, resolved });
                      if (res.error) overlays.toast(res.error, { kind: "err" });
                      else refresh();
                    }}
                  />
                ))
              )}
            </div>
          ),
        },
        {
          key: "runs",
          render: () => (
            <div className="kn-insp">
              <div className="kn-insp-sec">
                <div className="kn-insp-h">
                  <span>{t("spec.runs.agents")}</span>
                  <span className="num">{linkedAgents.length}</span>
                </div>
                {linkedAgents.length === 0 ? (
                  <div className="kn-card" style={{ color: "var(--secondary)" }}>
                    {t("spec.runs.empty")}
                  </div>
                ) : (
                  linkedAgents.map((ag) => (
                    <div key={ag.id} className="kn-card">
                      <strong>{ag.title}</strong>
                      <button
                        type="button"
                        className="btn ghost sm"
                        onClick={() => api.openTab(agentKey(ag.id), { dest: "workbench" })}
                      >
                        <Icon name="agent" cls="xs" />
                        <span>{t("spec.runs.openAgent")}</span>
                      </button>
                    </div>
                  ))
                )}
              </div>

              {taskLinks.length > 0 ? (
                <div className="kn-insp-sec">
                  <div className="kn-insp-h">
                    <span>{t("spec.runs.tasks")}</span>
                    <span className="num">{taskLinks.length}</span>
                  </div>
                  {taskLinks.map((tl) => (
                    <div key={tl.id} className="kn-card">
                      <span>{tl.taskText}</span>
                      <span className="kn-sb-badge">{tl.status}</span>
                    </div>
                  ))}
                </div>
              ) : null}

              <button
                type="button"
                className="btn ghost sm"
                onClick={() => openKnowledgeHistoryDialog(activeSource, hostStore, overlays, t)}
              >
                <Icon name="history" cls="xs" />
                <span>{t("spec.history.title")}</span>
              </button>
            </div>
          ),
        },
      ]}
    />
  );
}
