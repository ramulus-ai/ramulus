import type { PluginActivity, PluginDraft, PluginDraftProgress, PluginProposal } from "@ramulus/core";
import { type ReactNode, useEffect, useState } from "react";
import { type T, useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { BuildHistory } from "./BuildHistory.tsx";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";
import { DraftSource } from "./DraftSource.tsx";
import { type DraftActionChoice, draftActions } from "./draft-actions.ts";
import { PluginProblem, PluginRunView, RunDisplay } from "./PluginView.tsx";
import { previewProblemMessage } from "./problem.ts";
import { type DataChoice, RestoreChoices, stateChanges } from "./RetainedData.tsx";
import { sampleLifetime, sampleRow, sampleSnapshot } from "./sample-snapshot.ts";
import { TextTrial } from "./TextTrial.tsx";
import { openedView, useViewOwner } from "./view-owner.ts";

export function stageText(t: T, status: PluginDraft["status"]) {
  switch (status) {
    case "editing":
      return t("plugins.editing");
    case "checking":
      return t("recovery.checking");
    case "building":
      return t("plugins.building");
    case "sampling":
      return t("plugins.sampling");
    case "queued":
      return t("plans.status.queued");
    case "failed":
      return t("plugins.failed");
    case "cancelled":
      return t("plans.status.cancelled");
    case "interrupted":
      return t("plans.status.interrupted");
    case "superseded":
      return t("plugins.previous");
    case "ready":
    case "proposed":
      return t("studio.ready");
  }
}

function progressText(t: T, progress: PluginDraftProgress) {
  switch (progress.detail) {
    case "sources":
      return t("plugins.checkSource");
    case "types":
      return t("plugins.compile");
    case "sample":
      return t("plugins.checkSample");
    case "finalizing":
      return t("plugins.building");
    default:
      return stageText(t, progress.phase);
  }
}

function ApprovalSection({ older, children }: { older: string | null; children: ReactNode }) {
  const content = <div className="plugin-stack plugin-approval">{children}</div>;
  return older ? (
    <Disclosure variant="section" className="plugin-build-history" summary={older}>
      {content}
    </Disclosure>
  ) : (
    content
  );
}

export function DraftCard({
  openCopy,
  copyToLibrary,
  browseConversation,
  target,
  draft,
  data,
  offline,
  refresh,
}: {
  target: PluginTarget;
  copyToLibrary?: ((id: string) => void) | undefined;
  openCopy?: ((id: string) => void) | undefined;
  browseConversation?: (() => void) | undefined;
  draft: PluginDraft;
  data: PluginActivity;
  offline: boolean;
  refresh: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const overlays = useOverlays();
  const { busy, failure, perform, clearFailure } = usePluginMutation();
  const [choices, setChoices] = useState<DraftActionChoice | null>(null);
  const owner = useViewOwner();
  const [trial, setTrial] = useState<{
    runId: string;
    revision: number;
    mode: "sample" | "read";
    resumed: boolean;
  } | null>(null);
  const { workspaceId } = target;
  const { installation, run } = data;
  const { draftId, revision, status, previewRevision, diagnostic } = draft;
  const inProgress = ["queued", "checking", "building", "sampling"].includes(status);
  const issue = ["failed", "interrupted", "cancelled"].includes(status);
  const guidance = previewProblemMessage(diagnostic);
  const disabled = busy || offline;
  const actionList = (names: string[]) => new Intl.ListFormat(locale).format(names);
  const version = (n: number) => t("plugins.revision", { n: n.toLocaleString(locale) });
  const { actions, installed, review: proposal } = draftActions(draft, data, choices);
  const trialText =
    target.operator &&
    draft.textPreview &&
    draft.previewAction &&
    draft.previewDigest &&
    previewRevision &&
    run?.status === "succeeded" &&
    run.mode === "sample" &&
    run.generation === previewRevision &&
    run.actionId === draft.previewAction &&
    run.installationId === draftId &&
    typeof run.sampleInput === "string" &&
    typeof run.result === "string" ? (
      <TextTrial
        key={JSON.stringify([target.id, draftId, draft.previewAction])}
        target={target}
        draftId={draftId}
        revision={previewRevision}
        digest={draft.previewDigest}
        actionId={draft.previewAction}
        maxBytes={draft.textPreview.maxBytes}
        sample={run.sampleInput}
        result={run.result}
        offline={offline}
      />
    ) : null;
  const [kept, setKept] = useState<{ id: string; generation: number } | null>(null);
  const quick = !!trialText && !!draft.quickKeep && !installation && status === "ready" && previewRevision === revision;
  const keep = () =>
    void perform(async () => {
      if (!quick || !run || !draft.previewDigest || !draft.previewAction) throw Error("consent_expired");
      const result = await sendPlugin(target, "plugin.keep", {
        workspaceId,
        draftId,
        revision,
        digest: draft.previewDigest,
        actionId: draft.previewAction,
        runId: run.runId,
      });
      if (result.installationId !== draftId || result.generation !== "1") throw Error("outcome_unknown");
      setKept({ id: draftId, generation: 1 });
      refresh();
    });
  const undo = () =>
    void perform(async () => {
      if (!kept) return;
      await sendPlugin(target, "plugin.disable", {
        workspaceId,
        installationId: kept.id,
        expectedGeneration: kept.generation,
      });
      setKept(null);
      refresh();
    });
  const hasSample = !!run && (!!run.frame || run.result !== undefined);
  const [lastSample, remember] = useState<ReturnType<typeof sampleSnapshot>>(null);
  useEffect(() => {
    const now = Date.now();
    remember((current) => sampleSnapshot(current, target.session, draft, run, now, !offline));
  }, [target.session, draft, run, offline]);
  useEffect(() => {
    if (!lastSample) return;
    const expiry = setTimeout(
      () => remember((current) => (current === lastSample ? null : current)),
      Math.max(0, lastSample.seen + sampleLifetime - Date.now()),
    );
    return () => clearTimeout(expiry);
  }, [lastSample]);
  const snapshot =
    offline || !hasSample ? sampleSnapshot(lastSample, target.session, draft, run, Date.now(), false) : null;
  // A replacement frame retires a restarted sample. Keep deliberately opened
  // comparisons and real-data trials separate until the operator closes them.
  useEffect(() => {
    if (!trial?.resumed || !hasSample || !previewRevision || previewRevision <= trial.revision || offline) return;
    const retired = trial;
    owner.clear(true);
    setTrial(null);
    void sendPlugin(target, "plugin.preview.stop", { workspaceId, runId: retired.runId }).catch(() => {
      /* Host also expires inactive frames. */
    });
  }, [trial, hasSample, previewRevision, offline, target, workspaceId, owner]);
  const act = (type: "plugin.draft.cancel" | "plugin.draft.retry") =>
    void perform(async () => {
      await sendPlugin(target, type, { workspaceId, draftId, revision });
      refresh();
    });
  const test = (mode: "sample" | "read", rev: number, actionId?: string) =>
    void perform(async () => {
      if (mode === "read" && !(await overlays.confirm({ title: t("plugins.tryRead"), body: t("plugins.read") })))
        return;
      const runId = await owner.show(
        sendPlugin(target, "plugin.preview.start", {
          workspaceId,
          draftId,
          revision: rev,
          mode,
          ...(actionId ? { actionId } : {}),
        }).then((result) => openedView(target, result)),
      );
      setTrial({
        mode,
        revision: rev,
        runId,
        resumed: mode === "sample" && !actionId && !hasSample && rev === previewRevision,
      });
    });
  const closeTrial = () =>
    void perform(async () => {
      if (!trial) return;
      await sendPlugin(target, "plugin.preview.stop", { workspaceId, runId: trial.runId });
      owner.clear(true);
      setTrial(null);
    });
  const grants = (caps: NonNullable<PluginProposal["capabilities"]>) =>
    [
      ...(caps.includes("tool.invoke") ? [t("plugins.operationProgram")] : []),
      ...(caps.includes("connector.call") ? [t("plugins.operationHealth")] : []),
      ...(caps.includes("host.full") ? [t("plugins.systemAccess")] : []),
      ...(caps.includes("workspace.changes.read") ? [t("plugins.read")] : []),
      ...(caps.includes("workspace.files.read") || caps.includes("workspace.diff.read")
        ? [t("plugins.selectedRead")]
        : []),
      ...(caps.includes("state.read") ? [t("plugins.stateRead")] : []),
      ...(caps.includes("state.write") ? [t("plugins.stateWrite")] : []),
      ...(caps.includes("model.request") ? [t("plugins.modelSeparate")] : []),
      ...(caps.includes("agent.delegate") ? [t("plugins.piSeparate")] : []),
      ...(caps.includes("task.run") ? [t("plugins.testSeparate")] : []),
      ...(caps.includes("workspace.patch.apply") ? [t("plugins.editSeparate")] : []),
      ...(caps.includes("git.pr.draft") ? [t("plugins.pullSeparate")] : []),
    ].join(" · ") || t("plugins.sample");
  const permissionText = (p: PluginProposal) =>
    p.capabilities ? grants(p.capabilities) : t(p.source === "sample" ? "plugins.sample" : "plugins.read");
  const approve = (p: PluginProposal, retainedData?: DataChoice) =>
    void perform(async () => {
      const { digest, expectedGeneration, proposalId } = p;
      const key =
        retainedData === "restore"
          ? "plugins.restoreData"
          : retainedData === "discard"
            ? "plugins.discardData"
            : expectedGeneration && p.retainedBytes === undefined
              ? "library.plugins.update"
              : "library.market.install";
      const review = p.systemReview;
      if (
        !(await overlays.confirm({
          title: t(key),
          danger: retainedData === "discard" || !!p.systemReview,
          ok: review ? t("plugins.trustVersion") : t(key),
          body: (
            <div className="plugin-stack">
              <div>
                <strong>
                  <bdi>{draft.title}</bdi> · {version(p.revision)}
                </strong>{" "}
                <code>{digest.slice(0, 12)}</code>
                <div>{actionList(p.requestedActions)}</div>
              </div>
              <div>
                <strong>{permissionText(p)}</strong>
                {review ? (
                  <>
                    <div>{t("plugins.systemRisk", { principal: review.principal })}</div>
                    {review.members.length ? (
                      <div>
                        {t("plugins.sharedWith", {
                          members: actionList(review.members.map((m) => `${m.title} · ${m.digest.slice(0, 8)}`)),
                        })}
                      </div>
                    ) : null}
                  </>
                ) : p.entry === "script" ? (
                  <div>{t("plugins.privateScript")}</div>
                ) : null}
              </div>
              {review?.services?.length ? (
                <div className="plugin-preview">
                  {t("plugins.serviceHandoff", {
                    services: actionList(
                      review.services.map((s) => {
                        const time = new Intl.DateTimeFormat(locale, { timeStyle: "short" }).format(s.expiresAt);
                        return `${s.title} · ${s.actionId} (${time})`;
                      }),
                    ),
                  })}
                </div>
              ) : null}
              {p.stateKeys ? (
                <div>
                  {[t("plugins.stateKeys"), ...Object.entries(p.stateKeys).map(([name, id]) => `${id} → ${name}`)].join(
                    " · ",
                  )}
                </div>
              ) : null}
              {p.stateChange ? <div>{stateChanges(t, p.stateChange, "upgrade").join(" · ")}</div> : null}
              {retainedData === "discard" ? <strong>{t("plugins.irreversible")}</strong> : null}
              {review ? (
                <div className="plugin-caption">
                  <bdi>{target.workspaceName ?? workspaceId}</bdi> · Bun {review.version} ·{" "}
                  <code>{review.digest.slice(0, 12)}</code>
                </div>
              ) : null}
            </div>
          ),
        }))
      )
        return;
      const scope = { workspaceId, digest, expectedGeneration };
      const { operationId } = await sendPlugin(target, "plugin.prepare", {
        ...scope,
        proposalId,
        ...(p.stateKeys ? { acceptStateKeys: true as const } : {}),
        ...(p.systemReview ? { systemReview: p.systemReview.binding } : {}),
        ...(p.stateChange ? { stateReview: p.stateChange.review } : {}),
        ...(retainedData ? { retainedData } : {}),
      });
      if (!operationId) throw new Error("outcome_unknown");
      try {
        await sendPlugin(target, "plugin.activate", { ...scope, operationId });
      } finally {
        refresh();
      }
    });
  return (
    <section className="plugin-card plugin-draft" aria-label={draft.title}>
      <div className="plugin-line">
        <Icon name="sparkles" cls="sm" />
        <strong className="plugin-grow" dir="auto">
          {draft.title}
        </strong>
        {revision > 0 ? <span className="plugin-caption">{version(revision)}</span> : null}
        {browseConversation && data.conversationDraftCount ? (
          <button
            type="button"
            className="btn xs plugin-conversation-drafts"
            title={t("plugins.conversationDrafts")}
            aria-label={`${t("plugins.conversationDrafts")} · ${data.conversationDraftCount.toLocaleString(locale)}`}
            onClick={browseConversation}
          >
            <Icon name="folder" cls="xs" />
            {data.conversationDraftCount.toLocaleString(locale)}
          </button>
        ) : null}
      </div>
      <div className={`plugin-line${issue ? " plugin-warning" : ""}`} role="status" aria-live="polite">
        {inProgress ? <span className="spin" /> : null}
        <span className="plugin-grow">
          {guidance
            ? t(guidance)
            : draft.progress && inProgress
              ? progressText(t, draft.progress)
              : stageText(t, status)}
        </span>
        {inProgress ? (
          <button type="button" className="btn xs" disabled={disabled} onClick={() => act("plugin.draft.cancel")}>
            {t("common.cancel")}
          </button>
        ) : null}
        {issue && !(diagnostic?.code === "digest_mismatch" && diagnostic.retry === "edit") ? (
          <button type="button" className="btn xs" disabled={disabled} onClick={() => act("plugin.draft.retry")}>
            {t("common.retry")}
          </button>
        ) : null}
      </div>
      {draft.progress && inProgress ? (
        <div className="plugin-build-progress" role="status" aria-live="polite">
          <progress
            max={draft.progress.total}
            value={draft.progress.completed}
            aria-label={progressText(t, draft.progress)}
          />
          <span className="plugin-caption">
            {draft.progress.completed.toLocaleString(locale)} / {draft.progress.total.toLocaleString(locale)}
          </span>
        </div>
      ) : null}
      {data.buildHistory?.length ? <BuildHistory draft={draft} history={data.buildHistory} /> : null}
      {installation ? (
        <Disclosure
          variant="section"
          className="plugin-build-history"
          summary={t("plugins.installedGeneration", { n: installation.generation.toLocaleString(locale) })}
          trailing={
            installation.pinned ? (
              <Icon name="pin" cls="sm" />
            ) : installed ? (
              <Icon name="check" cls="sm" />
            ) : (
              <bdi dir="ltr">{installation.digest.slice(0, 12)}</bdi>
            )
          }
        >
          <div className="plugin-line plugin-caption">
            <code dir="ltr">{installation.digest.slice(0, 12)}</code>
            <bdi className="plugin-grow">{actionList(installation.actions)}</bdi>
          </div>
        </Disclosure>
      ) : null}
      {installation && installation.status !== "active" ? (
        <span role="status" className="plugin-warning">
          {t(
            installation.status === "quarantined"
              ? "plugins.blocked"
              : installation.status === "needsAttention"
                ? "plugins.changedVersion"
                : "plugins.inactive",
          )}
        </span>
      ) : null}
      {installation?.pinned && target.operator ? (
        <button
          type="button"
          className="btn sm"
          disabled={disabled}
          onClick={() =>
            void perform(async () => {
              await sendPlugin(target, "plugin.pin", {
                workspaceId,
                installationId: installation.installationId,
                expectedGeneration: installation.generation,
                pinned: false,
              });
              refresh();
            })
          }
        >
          {t("plugins.unpin")}
        </button>
      ) : null}
      {diagnostic?.file && revision < 1 ? (
        <code className="plugin-warning" dir="ltr">
          {[diagnostic.file, diagnostic.line, diagnostic.column].filter(Boolean).join(":")}
        </code>
      ) : null}
      {revision > 0 ? (
        <DraftSource
          target={target}
          draft={draft}
          openCopy={openCopy}
          copyToLibrary={copyToLibrary}
          offline={offline}
          refresh={refresh}
        />
      ) : null}
      {offline || failure ? (
        <PluginProblem
          reason={
            offline
              ? "offline"
              : failure === "outcome_unknown" && proposal?.systemReview?.services?.length
                ? "service_unknown"
                : (failure ?? "")
          }
          refresh={() => {
            clearFailure();
            refresh();
          }}
        />
      ) : null}
      {previewRevision && (hasSample || trial?.mode !== "sample" || trial.revision !== previewRevision) ? (
        <div className="plugin-preview plugin-stack">
          <div className="plugin-line plugin-caption">
            <strong className="plugin-grow">
              {t(previewRevision === revision ? (trialText ? "plugins.plain" : "plugins.sample") : "plugins.previous")}{" "}
              · {version(previewRevision)}
            </strong>
            {!hasSample ? (
              <button
                type="button"
                className="btn xs"
                disabled={disabled || !!trial}
                onClick={() => test("sample", previewRevision)}
              >
                {t("plugins.checkSample")}
              </button>
            ) : draft.previewAction && draft.selectionActions?.includes(draft.previewAction) ? (
              <span>{t("plugins.selectedRead")}</span>
            ) : draft.previewSource === "state" ? (
              <span>{t("plugins.privateValues")}</span>
            ) : draft.previewSource === "sample" ? null : (
              <button
                type="button"
                className="btn xs"
                disabled={disabled || !!trial}
                onClick={() => test("read", previewRevision)}
              >
                {t("plugins.tryRead")}
              </button>
            )}
          </div>
          {trialText ??
            (hasSample && run && !offline ? (
              <RunDisplay run={run} target={target} offline={offline} refresh={refresh} />
            ) : null)}
          {snapshot ? (
            <div className="plugin-stack">
              <time className="plugin-caption" dateTime={new Date(snapshot.seen).toISOString()}>
                {t("plugins.sampleSeen", {
                  time: new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(
                    snapshot.seen,
                  ),
                })}
              </time>
              {snapshot.rows.map((index) => {
                const row = sampleRow(index);
                return row ? (
                  <div className="plugin-line" key={row.path}>
                    <bdi className="plugin-grow">{row.path}</bdi>
                    <strong className="num">{row.lines.toLocaleString(locale)}</strong>
                  </div>
                ) : null;
              })}
            </div>
          ) : null}
        </div>
      ) : null}
      {draft.scriptActions && previewRevision ? (
        <div className="plugin-stack">
          {proposal?.entry === "script" && proposal.revision === previewRevision ? null : (
            <span className="plugin-caption">{t("plugins.privateScript")}</span>
          )}
          {draft.scriptActions.length > 1 ||
          (target.operator && !!installation && !installation.actions.includes(draft.scriptActions[0] ?? "")) ? (
            <>
              {target.operator ? <strong>{t("plugins.approveActions")}</strong> : null}
              {draft.scriptActions.map((id) => (
                <div className="plugin-line" key={id}>
                  {target.operator ? (
                    <button
                      type="button"
                      role="switch"
                      aria-label={id}
                      aria-checked={actions.includes(id)}
                      disabled={disabled || installation?.pinned || !draft.previewDigest}
                      className={`switch${actions.includes(id) ? " on" : ""}`}
                      onClick={() => {
                        clearFailure();
                        setChoices({
                          revision: previewRevision,
                          digest: draft.previewDigest ?? "",
                          actions:
                            draft.scriptActions?.filter((a) =>
                              a === id ? !actions.includes(a) : actions.includes(a),
                            ) ?? [],
                        });
                      }}
                    />
                  ) : null}
                  <div className="plugin-stack plugin-grow plugin-action-label">
                    <code dir="ltr">{id}</code>
                    {draft.actionPermissions
                      ?.filter((a) => a.id === id)
                      .map((a) => (
                        <span className="plugin-caption" key={a.id}>
                          {grants(a.uses)}
                        </span>
                      ))}
                  </div>
                  <button
                    type="button"
                    className="btn xs"
                    disabled={disabled || !!trial}
                    aria-label={`${t("plugins.checkSample")} · ${id}`}
                    onClick={() => test("sample", previewRevision, id)}
                  >
                    {t("plugins.checkSample")}
                  </button>
                </div>
              ))}
            </>
          ) : null}
        </div>
      ) : null}
      {trial ? (
        <div className="plugin-preview plugin-stack">
          <div className="plugin-line">
            <strong className="plugin-grow">
              {t(trial.mode === "sample" ? "plugins.sample" : "library.workspace")} · {version(trial.revision)}
            </strong>
            <button type="button" className="btn xs" disabled={disabled} onClick={closeTrial}>
              {t("common.close")}
            </button>
          </div>
          <PluginRunView target={target} runId={trial.runId} />
        </div>
      ) : null}
      {kept &&
      kept.id === draftId &&
      (!installation || (installation.generation === kept.generation && installation.status === "active")) ? (
        <div role="status" className="plugin-line">
          <span className="plugin-grow">
            {t("plugins.keptHere")} · <bdi>{target.workspaceName ?? workspaceId}</bdi>
          </span>
          <button type="button" className="btn sm" disabled={disabled} onClick={undo}>
            {t("common.undo")}
          </button>
        </div>
      ) : quick ? (
        <div className="plugin-line">
          <button type="button" className="btn sm primary" disabled={disabled} onClick={keep}>
            {t("plugins.keepHere")}
          </button>
          <bdi className="plugin-caption">{target.workspaceName ?? workspaceId}</bdi>
        </div>
      ) : null}
      {target.operator &&
      !quick &&
      previewRevision &&
      draft.previewDigest &&
      draft.previewAction &&
      !installed &&
      (!proposal || proposal.revision !== previewRevision) ? (
        <button
          type="button"
          className="btn sm"
          disabled={disabled || installation?.pinned || !actions.length}
          onClick={() =>
            void perform(async () => {
              if (!draft.previewDigest || !draft.previewAction) return;
              await sendPlugin(target, "plugin.propose", {
                workspaceId,
                draftId,
                revision: previewRevision,
                digest: draft.previewDigest,
                requestedActions: actions,
              });
              refresh();
            })
          }
        >
          {t("plugins.reviewDraft")} · {version(previewRevision)}
        </button>
      ) : null}
      {target.operator && !quick && proposal ? (
        <ApprovalSection
          key={proposal.proposalId}
          older={
            proposal.revision === previewRevision
              ? null
              : t("plugins.olderProposal", { n: proposal.revision.toLocaleString(locale) })
          }
        >
          <div className="plugin-line">
            <strong className="plugin-grow">
              {version(proposal.revision)} · {actionList(proposal.requestedActions)}
            </strong>
            <code>{proposal.digest.slice(0, 12)}</code>
          </div>
          {proposal.entry === "script" ? <strong>{t("plugins.privateScript")}</strong> : null}
          {installation?.dataLocked || proposal.stateConflict ? (
            <span role="status" className="plugin-warning">
              {t(installation?.dataLocked ? "plugins.dataLocked" : "plugins.stateTypeConflict")}
            </span>
          ) : proposal.stateChange ? (
            <span className="plugin-state-changes">{stateChanges(t, proposal.stateChange, "upgrade").join(" · ")}</span>
          ) : null}
          {proposal.stateKeys ? (
            <div className="plugin-stack">
              <strong>{t("plugins.stateKeys")}</strong>
              {Object.entries(proposal.stateKeys).map(([name, id]) => (
                <code key={id} dir="ltr">
                  {id} → {name}
                </code>
              ))}
            </div>
          ) : null}
          <div className="plugin-line">
            {proposal.actionPermissions &&
            new Set(proposal.actionPermissions.map(({ uses }) => [...uses].sort().join(","))).size > 1 ? (
              <div className="plugin-stack plugin-grow">
                {proposal.actionPermissions.map(({ id, uses }) => (
                  <div key={id}>
                    <code>{id}</code> · {grants(uses)}
                  </div>
                ))}
              </div>
            ) : (
              <span className="plugin-grow">{permissionText(proposal)}</span>
            )}
            {proposal.revision !== previewRevision ? (
              <button
                type="button"
                className="btn xs"
                disabled={disabled || !!trial}
                onClick={() => test("sample", proposal.revision)}
              >
                {t("plugins.checkSample")}
              </button>
            ) : null}
            {proposal.retainedBytes ? (
              <RestoreChoices
                bytes={proposal.retainedBytes}
                disabled={disabled}
                install={(choice) => approve(proposal, choice)}
              />
            ) : (
              <button
                type="button"
                className="btn sm primary"
                disabled={disabled || !!installation?.dataLocked || !!proposal.stateConflict}
                onClick={() => approve(proposal)}
              >
                {t(
                  proposal.expectedGeneration && proposal.retainedBytes === undefined
                    ? "library.plugins.update"
                    : "library.market.install",
                )}
              </button>
            )}
          </div>
        </ApprovalSection>
      ) : null}
    </section>
  );
}
