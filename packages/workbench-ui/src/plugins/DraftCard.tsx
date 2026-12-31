import {
  PLUGIN_HOME,
  type PluginActivity,
  type PluginDetails,
  type PluginDraft,
  type PluginDraftProgress,
  type PluginInstallation,
  type PluginProposal,
  type PluginRun,
  pluginSourceCredit,
} from "@ramulus/core";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { type T, useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { AgentChanges } from "./AgentChanges.tsx";
import { BuildHistory } from "./BuildHistory.tsx";
import { pluginCreditLabel } from "./change-routes.ts";
import { type PluginTarget, sendPlugin, usePluginMutation, usePluginProjection } from "./connection.ts";
import { DraftSource } from "./DraftSource.tsx";
import { canResumeText, type DraftActionChoice, draftActions, inlineInstall } from "./draft-actions.ts";
import { canRestore, useInstallationActions } from "./InstallationActions.tsx";
import { PluginProblem, PluginRunView, RunDisplay } from "./PluginView.tsx";
import { previewProblemMessage } from "./problem.ts";
import { type DataChoice, RestoreChoices, stateChanges } from "./RetainedData.tsx";
import { sampleLifetime, sampleRow, sampleSnapshot } from "./sample-snapshot.ts";
import { TextTrial } from "./TextTrial.tsx";
import { permissionText as describePermissions, VersionChanges } from "./VersionChanges.tsx";
import { openedView, useViewOwner } from "./view-owner.ts";

export function stageText(t: T, status: PluginDraft["status"]) {
  switch (status) {
    case "editing":
      return t("plugins.awaitFirstSave");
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

function UpdatedDraft({
  target,
  item,
  previousDigest,
  disabled,
  perform,
  refresh,
}: {
  target: PluginTarget;
  item: PluginInstallation;
  previousDigest: string;
  disabled: boolean;
  perform: ReturnType<typeof usePluginMutation>["perform"];
  refresh: () => void;
}) {
  const t = useT();
  const { restore } = useInstallationActions(target, item, perform, refresh);
  const [previous, setPrevious] = useState<PluginDetails["history"][number]>();
  const { workspaceId, installationId, generation, digest } = item;
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([target.session, controller.signal]);
    void target.api
      .details(workspaceId, installationId, signal)
      .then((data) => {
        const current = data.installation;
        if (
          signal.aborted ||
          current.workspaceId !== workspaceId ||
          current.installationId !== installationId ||
          current.generation !== generation ||
          current.digest !== digest ||
          current.status !== "active" ||
          current.pinned ||
          current.dataLocked
        )
          return;
        // Never substitute a different healthy version when this exact one is missing.
        const candidate = data.history.find((v) => v.generation === generation - 1 && v.digest === previousDigest);
        if (candidate && canRestore(data, candidate)) setPrevious(candidate);
      })
      .catch(() => {
        // The update succeeded. Recovery remains available from installation details.
      });
    return () => controller.abort();
  }, [target.api, target.session, workspaceId, installationId, generation, digest, previousDigest]);
  return (
    <div role="status" className="plugin-line">
      <span className="plugin-grow">{t("library.plugins.updated", { name: item.title })}</span>
      {previous ? (
        <button type="button" className="btn sm" disabled={disabled} onClick={() => restore(previous, true)}>
          {t("common.undo")}
        </button>
      ) : null}
    </div>
  );
}

export function DraftCard({
  conversation,
  openCopy,
  copyToLibrary,
  browseConversation,
  askAgent,
  followUp,
  writing,
  target,
  draft,
  data,
  offline,
  refresh,
}: {
  target: PluginTarget;
  conversation?: boolean;
  copyToLibrary?: ((id: string) => void) | undefined;
  openCopy?: ((id: string) => void) | undefined;
  browseConversation?: (() => void) | undefined;
  askAgent?: ((draft: PluginDraft) => void) | undefined;
  followUp?: ((prompt: string) => void) | undefined;
  writing?: boolean | undefined;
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
    actionId: string | undefined;
    revision: number;
    mode: "sample" | "read";
    resumed: boolean;
    page?: string | undefined;
  } | null>(null);
  const { workspaceId } = target;
  const workspace =
    workspaceId === PLUGIN_HOME
      ? null
      : [target.remoteName, target.workspaceName || workspaceId].filter(Boolean).join(" · ");
  const { installation, run } = data;
  const { draftId, revision, status, previewRevision, diagnostic } = draft;
  const inProgress = ["queued", "checking", "building", "sampling"].includes(status);
  const issue = ["failed", "interrupted", "cancelled"].includes(status);
  // Retry rebuilds the same saved files. A source fix needs a new checkpoint.
  const repair = issue && (diagnostic ? diagnostic.retry === "edit" : status === "failed");
  const retry = issue && (!diagnostic || diagnostic.retry === "refresh" || diagnostic.retry === "reauthorize");
  const guidance =
    previewProblemMessage(diagnostic) ?? (diagnostic?.retry === "reauthorize" ? "plugins.scopeChanged" : null);
  const [update, setUpdate] = useState<{
    session: AbortSignal;
    id: string;
    revision: number;
    generation: number;
    digest: string;
    previousDigest: string;
  } | null>(null);
  const [toggle, setToggle] = useState<{
    id: string;
    generation: number;
    digest: string;
    enabled: boolean;
    seq: number;
  } | null>(null);
  const waiting =
    toggle?.id === draftId && (installation ? installation.generation < toggle.generation : data.seq <= toggle.seq);
  const disabled = busy || offline || waiting;
  // The subscription usually delivers the new generation before the receipt.
  // Revalidate only if the projection still trails the accepted command.
  useEffect(() => {
    if (!waiting || offline) return;
    const fallback = setTimeout(refresh, 500);
    return () => clearTimeout(fallback);
  }, [waiting, offline, refresh]);
  const actionList = (names: string[]) => new Intl.ListFormat(locale).format(names);
  const version = (n: number) => t("plugins.revision", { n: n.toLocaleString(locale) });
  const { actions, installed, review: proposal } = draftActions(draft, data, choices);
  const primaryText = draft.textActions?.find((action) => action.actionId === draft.previewAction);
  const trialAction =
    trial?.mode === "sample" && trial.revision === previewRevision
      ? trial.resumed
        ? primaryText
        : draft.textActions?.find((action) => action.actionId === trial.actionId)
      : undefined;
  const renderTextTrial = (example: PluginRun | null, action: typeof primaryText) =>
    target.operator &&
    action &&
    draft.previewDigest &&
    previewRevision &&
    example?.status === "succeeded" &&
    !example.diagnostic &&
    example.workspaceId === workspaceId &&
    example.mode === "sample" &&
    example.generation === previewRevision &&
    example.actionId === action.actionId &&
    example.installationId === draftId &&
    typeof example.sampleInput === "string" &&
    typeof example.result === "string" ? (
      <TextTrial
        key={JSON.stringify([target.id, draftId, action.actionId])}
        target={target}
        draftId={draftId}
        revision={previewRevision}
        digest={draft.previewDigest}
        actionId={action.actionId}
        maxBytes={action.maxBytes}
        sample={example.sampleInput}
        result={example.result}
        offline={offline}
      />
    ) : null;
  // The first sample of a draft built elsewhere belongs to this card.
  // Mount its text editor in the same slot as the next saved revision.
  // A conversation can display the Agent's table but cannot borrow its
  // session to load code. A click opens a fresh, operator-owned sample.
  const localTrial =
    target.operator &&
    trial?.resumed &&
    trial.revision === previewRevision &&
    (trial.page || (!draft.runId && !run && trialAction))
      ? trial
      : null;
  const localId = localTrial?.runId;
  const loadSample = useCallback(
    async (signal: AbortSignal) => {
      if (!localId) throw Error("scope_changed");
      const sample = await target.api.run(workspaceId, localId, signal);
      return { seq: sample.seq ?? 0, run: sample, target };
    },
    [target, workspaceId, localId],
  );
  const local = usePluginProjection(localId ? target : null, localId ?? "", loadSample, ({ events }, current) =>
    events.some(
      (e) =>
        (e.resourceId === localId && e.seq > current.seq) ||
        e.type === "plugin.access.changed" ||
        e.type === "plugin.installation.changed",
    ),
  );
  const primaryRun = !localTrial
    ? run
    : !local.offline && local.data?.target === target && local.data.run.runId === localId
      ? local.data.run
      : null;
  const trialText = renderTextTrial(primaryRun, primaryText);
  const sampleVersion = (n: number, actionId?: string) =>
    actionId && (draft.scriptActions?.length ?? 0) > 1 ? `${version(n)} · ${actionId}` : version(n);
  const kept =
    toggle?.enabled && toggle.id === draftId && toggle.digest === draft.previewDigest && previewRevision === revision
      ? toggle
      : null;
  const resume =
    trialText && run && installation && !proposal && canResumeText(draft, installation) ? installation : null;
  const quick =
    !!resume ||
    ((!!trialText || localTrial) &&
      !!draft.quickKeep &&
      !installation &&
      status === "ready" &&
      previewRevision === revision);
  const keep = (example: PluginRun) =>
    void perform(async () => {
      if (!quick || !draft.previewDigest || !draft.previewAction) throw Error("consent_expired");
      const generation = resume ? resume.generation + 1 : 1;
      const result = resume
        ? await sendPlugin(target, "plugin.enable", {
            workspaceId,
            installationId: draftId,
            expectedGeneration: resume.generation,
          })
        : await sendPlugin(target, "plugin.keep", {
            workspaceId,
            draftId,
            revision,
            digest: draft.previewDigest,
            actionId: draft.previewAction,
            runId: example.runId,
          });
      if (result.installationId !== draftId || result.generation !== String(generation)) throw Error("outcome_unknown");
      setToggle({ id: draftId, generation, digest: draft.previewDigest, enabled: true, seq: data.seq });
    });
  const keepButton = (example: PluginRun) => (
    <div className="plugin-line">
      <button type="button" className="btn sm primary" disabled={disabled} onClick={() => keep(example)}>
        {t(resume ? "plugins.enableHere" : "plugins.keepHere")}
      </button>
    </div>
  );
  const undo = () =>
    void perform(async () => {
      if (!kept) return;
      const result = await sendPlugin(target, "plugin.disable", {
        workspaceId,
        installationId: kept.id,
        expectedGeneration: kept.generation,
      });
      const generation = kept.generation + 1;
      if (result.installationId !== kept.id || result.generation !== String(generation)) throw Error("outcome_unknown");
      setToggle({ ...kept, generation, enabled: false, seq: data.seq });
    });
  const hasSample = !!run && (!!run.frame || run.result !== undefined);
  const restoring = !!primaryText && (run?.status === "queued" || run?.status === "running");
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
  // A newer successful build may not expose its frame to this workspace.
  // Retire the old default sample so the new one can run. Keep explicit
  // comparisons and real-data trials open until the operator closes them.
  useEffect(() => {
    if (!trial?.resumed || !previewRevision || previewRevision <= trial.revision || offline) return;
    const retired = trial;
    owner.clear(true);
    setTrial(null);
    void sendPlugin(target, "plugin.preview.stop", { workspaceId, runId: retired.runId }).catch(() => {
      /* Host also expires inactive frames. */
    });
  }, [trial, previewRevision, offline, target, workspaceId, owner]);
  const act = (type: "plugin.draft.cancel" | "plugin.draft.retry") =>
    void perform(async () => {
      await sendPlugin(target, type, { workspaceId, draftId, revision });
      refresh();
    });
  const test = (mode: "sample" | "read", rev: number, actionId?: string, page?: string) =>
    void perform(async () => {
      if (mode === "read") {
        if (!workspace) return;
        const uses = draft.actionPermissions?.find((a) => a.id === draft.previewAction)?.uses;
        const reads = uses?.filter((cap) => cap === "workspace.directory.read" || cap === "workspace.changes.read");
        const approved = await overlays.confirm({
          title: t("plugins.tryRead"),
          body: (
            <div className="plugin-stack">
              <strong>
                <bdi>{workspace}</bdi> · {version(rev)}
              </strong>
              <span>
                {reads?.length
                  ? describePermissions(t, reads)
                  : t(draft.previewSource === "workspace.directory.read" ? "plugins.directoryRead" : "plugins.read")}
              </span>
            </div>
          ),
        });
        if (!approved) return;
      }
      if (
        mode === "sample" &&
        !actionId &&
        !hasSample &&
        !inProgress &&
        rev === previewRevision &&
        primaryText &&
        draft.runId &&
        run?.runId === draft.runId
      ) {
        await sendPlugin(target, "plugin.preview.start", {
          workspaceId,
          draftId,
          revision: rev,
          mode,
          resumeRunId: draft.runId,
        });
        refresh();
        return;
      }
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
        actionId,
        revision: rev,
        runId,
        page,
        resumed: mode === "sample" && !actionId && (!hasSample || !!page) && rev === previewRevision,
      });
    });
  const closeTrial = () =>
    void perform(async () => {
      if (!trial) return;
      await sendPlugin(target, "plugin.preview.stop", { workspaceId, runId: trial.runId });
      owner.clear(true);
      setTrial(null);
    });
  const expiredTrial = (example: PluginRun) =>
    trial &&
    trialAction &&
    example.diagnostic?.code === "stale_frame" &&
    example.mode === "sample" &&
    example.workspaceId === workspaceId &&
    example.installationId === draftId &&
    example.generation === trial.revision &&
    example.actionId === trialAction.actionId ? (
      <div className="plugin-line">
        <span className="plugin-grow plugin-caption" role="status">
          {t("plugins.sampleExpired")}
        </span>
        <button
          type="button"
          className="btn xs"
          disabled={disabled}
          onClick={() => test("sample", trial.revision, trial.actionId)}
        >
          {t("plugins.checkSample")}
        </button>
      </div>
    ) : null;
  const grants = (caps: NonNullable<PluginProposal["capabilities"]>) => describePermissions(t, caps);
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
      const inline = !!trialText && !!run && !installation && !retainedData && inlineInstall(draft, p);
      if (
        !inline &&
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
              <VersionChanges proposal={p} />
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
              <div className="plugin-caption">
                {t("plugins.workspace")}
                {review ? (
                  <>
                    {" "}
                    · Bun {review.version} · <code>{review.digest.slice(0, 12)}</code>
                  </>
                ) : null}
              </div>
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
        const result = await sendPlugin(target, "plugin.activate", { ...scope, operationId });
        const generation = expectedGeneration + 1;
        if (result.installationId !== draftId || result.generation !== String(generation))
          throw Error("outcome_unknown");
        if (
          installation?.status === "active" &&
          installation.workspaceId === workspaceId &&
          installation.installationId === draftId &&
          installation.generation === expectedGeneration &&
          installation.digest !== digest
        )
          setUpdate({
            session: target.session,
            id: draftId,
            revision,
            generation,
            digest,
            previousDigest: installation.digest,
          });
      } finally {
        refresh();
      }
    });
  const credit = pluginSourceCredit(
    draft.provenance,
    !!draft.sourceDigest && draft.sourceDigest !== draft.provenance?.sourceDigest,
  );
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
      {credit ? <bdi className="plugin-caption">{pluginCreditLabel(t, credit)}</bdi> : null}
      <div className={`plugin-line${issue ? " plugin-warning" : ""}`} role="status" aria-live="polite">
        {inProgress ? <span className="spin" /> : null}
        <span className="plugin-grow">
          {guidance
            ? t(guidance)
            : draft.progress && inProgress
              ? progressText(t, draft.progress)
              : status === "editing" && writing
                ? t("plugins.editing")
                : stageText(t, status)}
        </span>
        {followUp && !inProgress ? (
          <button
            className="btn xs"
            type="button"
            disabled={disabled}
            onClick={() =>
              followUp(
                t(repair ? "plugins.repairPrompt" : "plugins.continuePrompt", {
                  id: draftId,
                  revision: String(revision),
                }),
              )
            }
          >
            {t(repair ? "plugins.repairDraft" : "plugins.continueDraft")}
          </button>
        ) : null}
        {inProgress ? (
          <button type="button" className="btn xs" disabled={disabled} onClick={() => act("plugin.draft.cancel")}>
            {t("common.cancel")}
          </button>
        ) : null}
        {retry ? (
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
          summary={
            data.installedRevision
              ? `${t("library.installedTag")} · ${version(data.installedRevision)}`
              : t("plugins.installedGeneration", { n: installation.generation.toLocaleString(locale) })
          }
          trailing={
            installation.pinned ? (
              <Icon name="pin" cls="sm" />
            ) : installed ? (
              <Icon name="check" cls="sm" />
            ) : resume ? null : (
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
      {installation && installation.status !== "active" && !resume ? (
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
          askAgent={askAgent}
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
      {previewRevision &&
      (hasSample || localTrial || trial?.mode !== "sample" || trial.revision !== previewRevision) ? (
        <div className="plugin-preview plugin-stack">
          <div className="plugin-line plugin-caption">
            <strong className="plugin-grow">
              {t(previewRevision === revision ? (trialText ? "plugins.plain" : "plugins.sample") : "plugins.previous")}{" "}
              · {sampleVersion(previewRevision, trialText ? draft.previewAction : undefined)}
            </strong>
            {localTrial ? (
              <button type="button" className="btn xs" disabled={disabled} onClick={closeTrial}>
                {t("common.close")}
              </button>
            ) : restoring ? (
              <span role="status">{t("common.loading")}</span>
            ) : !hasSample ? (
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
            ) : draft.previewSource === "sample" || !workspace ? null : (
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
            (localTrial && primaryRun ? expiredTrial(primaryRun) : null) ??
            (localTrial && local.offline ? (
              <PluginProblem
                reason={local.readFailure ?? "offline"}
                refresh={target.online ? local.refresh : undefined}
              />
            ) : localTrial && !primaryRun ? (
              <span role="status">{t("common.loading")}</span>
            ) : (hasSample || localTrial) && primaryRun && !offline ? (
              <RunDisplay
                run={primaryRun}
                target={target}
                offline={offline}
                draftPage={
                  localTrial?.page
                    ? { selected: localTrial.page }
                    : conversation &&
                        !localTrial &&
                        primaryRun.generation === previewRevision &&
                        primaryRun.installationId === draftId &&
                        primaryRun.runId === draft.runId
                      ? {
                          disabled: disabled || !!trial,
                          open: (page) => test("sample", previewRevision, undefined, page),
                        }
                      : undefined
                }
                refresh={localTrial ? local.refresh : refresh}
              />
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
      {trial && !localTrial && (!trial.resumed || trial.revision === previewRevision) ? (
        <div className="plugin-preview plugin-stack">
          <div className="plugin-line">
            <strong className="plugin-grow">
              {trial.mode === "sample" ? t(trialAction ? "plugins.plain" : "plugins.sample") : <bdi>{workspace}</bdi>} ·{" "}
              {sampleVersion(trial.revision, trial.actionId ?? trialAction?.actionId)}
            </strong>
            <button type="button" className="btn xs" disabled={disabled} onClick={closeTrial}>
              {t("common.close")}
            </button>
          </div>
          <PluginRunView
            target={target}
            runId={trial.runId}
            renderSample={
              trialAction ? (example) => expiredTrial(example) ?? renderTextTrial(example, trialAction) : undefined
            }
          />
        </div>
      ) : null}
      {target.operator &&
      !offline &&
      update &&
      update.session === target.session &&
      update.id === draftId &&
      update.revision === revision &&
      installation?.workspaceId === workspaceId &&
      installation.installationId === draftId &&
      installation.generation === update.generation &&
      installation.digest === update.digest &&
      installation.status === "active" &&
      !installation.pinned &&
      !installation.dataLocked ? (
        <UpdatedDraft
          key={update.generation}
          target={target}
          item={installation}
          previousDigest={update.previousDigest}
          disabled={disabled}
          perform={perform}
          refresh={() => {
            setUpdate(null);
            refresh();
          }}
        />
      ) : null}
      {kept && (waiting || (installation?.generation === kept.generation && installation.status === "active")) ? (
        <div role="status" className="plugin-line">
          <span className="plugin-grow">{t("plugins.keptHere")}</span>
          <button type="button" className="btn sm" disabled={disabled} onClick={undo}>
            {t("common.undo")}
          </button>
        </div>
      ) : quick && trialText && primaryRun ? (
        keepButton(primaryRun)
      ) : null}
      {data.editOriginal && copyToLibrary ? (
        <AgentChanges
          key={JSON.stringify([target.id, draftId, revision, draft.sourceDigest, data.editOriginal.draftId])}
          target={target}
          draft={draft}
          original={data.editOriginal}
          offline={disabled}
          openOriginal={copyToLibrary}
        />
      ) : null}
      {target.operator &&
      !data.editOriginal &&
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
      {target.operator && !data.editOriginal && !quick && proposal ? (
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
          <div>
            {proposal.entry === "script" ? <div className="plugin-caption">{t("plugins.privateScript")}</div> : null}
          </div>
          <VersionChanges proposal={proposal} />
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
