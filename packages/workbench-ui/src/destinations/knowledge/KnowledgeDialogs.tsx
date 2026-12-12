// Shared dialogs for Spec: Built-in Git History & Rollback and Promote Global -> Project.
import type { HostStore } from "@ramulus/client";
import type { KnowledgeHistoryEntry, KnowledgePromotePreview, KnowledgeSource, Workspace } from "@ramulus/core";
import { useEffect, useId, useState } from "react";
import { runCommand } from "../../host.tsx";
import { type T, useLocale } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import type { Overlays } from "../../ui/overlays.tsx";
import { WizardFooter, WizardHead, WizardStep, WizardToggleList, WizardToggleRow } from "../../ui/Wizard.tsx";
import { UnifiedDiffView } from "./KnowledgeMarkdownView.tsx";
import { KnowledgeWorkspaceField } from "./KnowledgePickers.tsx";

function HistoryDialogBody({
  source,
  hostStore,
  overlays,
  t,
  close,
}: {
  source: KnowledgeSource;
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  close: () => void;
}) {
  const locale = useLocale();
  const [entries, setEntries] = useState<KnowledgeHistoryEntry[] | null>(null);
  const [busyCommit, setBusyCommit] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void hostStore.client.knowledge
      ?.sourceHistory(source.id, 30)
      .then((list) => {
        if (alive) setEntries(list);
      })
      .catch(() => {
        if (alive) setEntries([]);
      });
    return () => {
      alive = false;
    };
  }, [hostStore, source.id]);

  const rollback = async (entry: KnowledgeHistoryEntry) => {
    const ok = await overlays.confirm({
      title: t("spec.history.rollback"),
      body: t("spec.history.rollbackConfirm", { commit: entry.shortCommit }),
      ok: t("spec.history.rollback"),
    });
    if (!ok) return;
    setBusyCommit(entry.commit);
    try {
      const res = await runCommand(hostStore, "knowledge.history.rollback", {
        sourceId: source.id,
        commit: entry.commit,
      });
      if (res.error) {
        overlays.toast(res.error, { kind: "err" });
        return;
      }
      overlays.toast(t("spec.history.restored", { commit: entry.shortCommit }), { kind: "ok" });
      close();
    } finally {
      setBusyCommit(null);
    }
  };

  if (entries === null) {
    return (
      <div className="wiz-form">
        <div className="kn-scan-card">
          <span className="spin" />
          <span>…</span>
        </div>
        <WizardFooter onCancel={close} cancelLabel={t("common.close")} />
      </div>
    );
  }
  if (entries.length === 0) {
    return (
      <div className="wiz-form">
        <div className="kn-static-note">{t("spec.history.empty")}</div>
        <WizardFooter onCancel={close} cancelLabel={t("common.close")} />
      </div>
    );
  }

  return (
    <div className="wiz-form">
      <WizardStep stepKey="history">
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {entries.map((entry, idx) => (
            <div key={entry.commit} className="kn-hist-item">
              <div className="kn-hist-top">
                <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                  <span className="kn-hist-sha">{entry.shortCommit}</span>
                  <strong className="ell" style={{ fontSize: "var(--text-nav)" }}>
                    {entry.subject}
                  </strong>
                </div>
                {idx > 0 ? (
                  <button
                    type="button"
                    className="btn ghost sm"
                    disabled={busyCommit !== null}
                    onClick={() => void rollback(entry)}
                  >
                    <Icon name="reset" cls="xs" />
                    <span>{t("spec.history.rollback")}</span>
                  </button>
                ) : null}
              </div>
              <div className="kn-comment-meta">
                <span>
                  {entry.author}
                  {entry.action ? ` · ${entry.action}` : ""}
                </span>
                <span>{new Date(entry.timestamp).toLocaleString(locale)}</span>
              </div>
            </div>
          ))}
        </div>
      </WizardStep>
      <WizardFooter onCancel={close} cancelLabel={t("common.close")} />
    </div>
  );
}

export function openKnowledgeHistoryDialog(
  source: KnowledgeSource,
  hostStore: HostStore,
  overlays: Overlays,
  t: T,
): void {
  overlays.dialog(
    (close) => <HistoryDialogBody source={source} hostStore={hostStore} overlays={overlays} t={t} close={close} />,
    {
      title: `${t("spec.history.title")} · ${source.label}`,
      cls: "wiz",
    },
  );
}

function PromoteDialogBody({
  source,
  workspaces,
  hostStore,
  overlays,
  t,
  close,
}: {
  source: KnowledgeSource;
  workspaces: readonly Workspace[];
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  close: () => void;
}) {
  const subPathId = useId();
  const defaultWs = workspaces.find((w) => w.id === source.workspaceId) ?? workspaces[0];
  const [targetWsId, setTargetWsId] = useState(defaultWs?.id ?? "");
  const [subPath, setSubPath] = useState("specs");
  const [switchScope, setSwitchScope] = useState(true);
  const [overwrite, setOverwrite] = useState(false);
  const [preview, setPreview] = useState<KnowledgePromotePreview | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!targetWsId || !subPath.trim()) return;
    let alive = true;
    const timer = setTimeout(() => {
      void hostStore.client.knowledge
        ?.promotePreview(source.id, targetWsId, subPath.trim())
        .then((p) => {
          if (alive) setPreview(p);
        })
        .catch(() => {
          if (alive) setPreview(null);
        });
    }, 180);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [hostStore, source.id, subPath, targetWsId]);

  const submit = async () => {
    if (!targetWsId || !subPath.trim() || busy) return;
    setBusy(true);
    try {
      const res = await runCommand(hostStore, "knowledge.source.promote", {
        sourceId: source.id,
        targetWorkspaceId: targetWsId,
        targetSubPath: subPath.trim(),
        overwriteExisting: overwrite,
        switchToProjectScope: switchScope,
      });
      if (res.error) {
        overlays.toast(res.error, { kind: "err" });
        return;
      }
      overlays.toast(t("spec.promoteDone", { count: res.receipt?.result?.copiedFiles ?? "0", path: subPath.trim() }), {
        kind: "ok",
      });
      close();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="wiz-form"
      onSubmit={(ev) => {
        ev.preventDefault();
        void submit();
      }}
    >
      <WizardStep stepKey="promote">
        <WizardHead title={t("spec.promoteTitle")} sub={t("spec.promoteSub")} />
        <KnowledgeWorkspaceField
          label={t("spec.wizard.workspaceField")}
          workspaceId={targetWsId}
          onChange={setTargetWsId}
          hostStore={hostStore}
          overlays={overlays}
          t={t}
          fallbackWorkspaces={workspaces}
          allowHomeFallback={false}
        />
        <div className="field kn-wiz-field">
          <label htmlFor={subPathId}>{t("spec.promoteSubpath")}</label>
          <input
            id={subPathId}
            className="input"
            value={subPath}
            onChange={(e) => setSubPath(e.target.value)}
            placeholder="specs"
          />
        </div>
        <WizardToggleList>
          <WizardToggleRow
            icon="link"
            title={t("spec.promoteSwitchScope")}
            checked={switchScope}
            onChange={setSwitchScope}
          />
          <WizardToggleRow icon="edit" title={t("spec.promoteOverwrite")} checked={overwrite} onChange={setOverwrite} />
        </WizardToggleList>
        {preview ? (
          <>
            {preview.conflictPaths.length > 0 ? (
              <div className="kn-banner is-warn" style={{ margin: 0 }}>
                <span className="kn-banner-l">
                  <Icon name="info" cls="sm" />
                  <span>{t("spec.promoteConflicts", { count: preview.conflictPaths.length })}</span>
                </span>
              </div>
            ) : null}
            <UnifiedDiffView files={preview.files.slice(0, 6)} />
          </>
        ) : null}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        primaryLabel={t("spec.promote")}
        primaryDisabled={busy || !targetWsId || !subPath.trim()}
      />
    </form>
  );
}

export function openPromoteSourceDialog(
  source: KnowledgeSource,
  workspaces: readonly Workspace[],
  hostStore: HostStore,
  overlays: Overlays,
  t: T,
): void {
  overlays.dialog(
    (close) => (
      <PromoteDialogBody
        source={source}
        workspaces={workspaces.filter((w) => !w.archived && !w.role)}
        hostStore={hostStore}
        overlays={overlays}
        t={t}
        close={close}
      />
    ),
    {
      title: t("spec.promote"),
      cls: "wiz wide",
    },
  );
}
