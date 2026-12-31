import type { PluginDraft, PluginDraftProgress, PluginSupport } from "@ramulus/core";
import { useCallback, useEffect, useState } from "react";
import { type T, useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { getActivePlatform } from "../platform-io.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { WizardOptionCard, WizardOptionGroup } from "../ui/Wizard.tsx";
import { pluginCopyId, pluginCreditLabel } from "./change-routes.ts";
import { storeBuild } from "./channel.ts";
import {
  type PluginTarget,
  samePluginEditor,
  sendPlugin,
  usePluginMutation,
  usePluginProjection,
  usePluginTarget,
} from "./connection.ts";
import { DraftCard, stageText } from "./DraftCard.tsx";

// Keep the index row aligned with the detailed draft card. The progress
// detail is a bounded contract key, so it is safe to render after reconnect.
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

import { forgetEditor, saveStarter } from "./DraftSource.tsx";
import { PersonalSync } from "./PersonalSync.tsx";
import { PluginProblem } from "./PluginView.tsx";
import { ImportSource } from "./SourceTransfer.tsx";

import {
  availableFormats,
  comparisonPageSource,
  type SourceFormat,
  type Starter,
  starterSource,
  supportsChangeReview,
} from "./templates.ts";

type ConversationDrafts = { agentId?: string | undefined; followUp?: ((prompt: string) => void) | undefined };
type Props = { target: PluginTarget; initial?: string } & ConversationDrafts;
function useDraftSupport(target: PluginTarget) {
  const [attempt, retry] = useState(0);
  const [response, setResponse] = useState<{ attempt: number; session: AbortSignal; value: PluginSupport | null }>();
  useEffect(() => {
    if (!target.online) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([target.session, controller.signal]);
    const finish = (value: PluginSupport | null) => {
      if (!signal.aborted) setResponse({ attempt, session: target.session, value });
    };
    void target.api.capabilities(signal).then(finish, () => finish(null));
    return () => controller.abort();
  }, [target.api, target.session, target.online, attempt]);
  const result = response?.attempt === attempt && response.session === target.session ? response.value : undefined;
  return {
    support: result ?? null,
    loading: result === undefined,
    failed: result === null,
    retry: () => retry((n) => n + 1),
  };
}

export function StartDraft({
  hub = false,
  target,
  draftId,
  title,
  select,
  offline,
  refresh,
}: {
  hub?: boolean;
  target: PluginTarget;
  draftId?: string;
  title?: string;
  select: (id: string) => void;
  offline: boolean;
  refresh: () => void;
}) {
  const t = useT();
  const { busy, failure, perform } = usePluginMutation();
  const [format, setFormat] = useState<SourceFormat>("TS");
  const [starter, setStarter] = useState<Starter>("dedupe");
  const [allTemplates, setAllTemplates] = useState(!hub);
  const { support, loading, failed, retry } = useDraftSupport(target);
  const scripts = support?.entries.includes("script");
  const platform = getActivePlatform();
  const interactive =
    !storeBuild &&
    target.operator &&
    platform?.kind === "web" &&
    platform.createPluginPageWorker &&
    globalThis.isSecureContext &&
    availableFormats("compareModules", support).length > 0;
  const choices: Starter[] = scripts ? ["dedupe", "ranking", interactive ? "compareModules" : "changeCount"] : [];
  if (!storeBuild && availableFormats("coverageTrend", support).length) choices.push("coverageTrend");
  if (interactive) choices.push("changeCount");
  if (!storeBuild && availableFormats("offlineReport", support).length) choices.push("offlineReport");
  if (!storeBuild && availableFormats("changeSections", support).length) choices.push("changeSections");
  if (supportsChangeReview(support)) choices.push("changeReview");
  if (scripts && support?.capabilities.includes("state.write")) choices.push("counter");
  if (scripts && support?.capabilities.includes("workspace.patch.apply")) choices.push("finalLine");
  if (scripts && support?.capabilities.includes("model.request")) choices.push("modelReview");
  if (scripts && support?.features.includes("pi-review") && support.capabilities.includes("agent.delegate"))
    choices.push("piReview");
  if (scripts && support?.capabilities.includes("task.run")) choices.push("stagedTest");
  if (scripts && support?.capabilities.includes("git.pr.draft")) choices.push("pullDraft");
  if (!storeBuild && target.operator && !target.remoteName) {
    if (availableFormats("pushBranch", support).length) choices.push("pushBranch");
    if (availableFormats("checkLayout", support).length) choices.push("checkLayout");
  }
  const formats = availableFormats(starter, support);
  const [customName, setName] = useState<string | null>(title ?? null);
  const name = customName ?? t(`plugins.${starter}`);
  const create = () =>
    void perform(async () => {
      const id =
        draftId ??
        (await sendPlugin(target, "plugin.draft.create", { workspaceId: target.workspaceId, title: name.trim() }))
          .draftId;
      if (!id) throw Error("outcome_unknown");
      const source = starterSource(
        starter,
        format,
        name.trim(),
        {
          tests: t("plugins.includeTests"),
          links: { review: t("plugins.modelReview"), test: t("plugins.stagedTest"), draft: t("plugins.pullDraft") },
          area: t("plugins.stageFilter"),
          add: t("plugins.increment"),
          changes: {
            staged: t("changes.staged"),
            unstaged: t("changes.unstaged"),
            empty: t("changes.empty"),
            files: t("changes.files"),
          },
          report: {
            name: t("common.name"),
            sample: t("plugins.sample"),
            coverage: t("plugins.offlineReport"),
            compare: t("plugins.compareModules"),
            values: t("plugins.showAllValues"),
          },
        },
        support,
      );
      try {
        const path = starter === "dedupe" ? "dedupe.ts" : `plugin.${format.toLowerCase()}`;
        const sources = [{ path, text: source }];
        if (starter === "compareModules") {
          const page = comparisonPageSource({
            coverage: t("plugins.offlineReport"),
            next: t("sysPerm.guideNext"),
            values: t("plugins.showAllValues"),
            empty: t("plugins.noRows"),
          });
          sources.push({ path: "page.tsx", text: page });
        }
        await saveStarter(target, id, sources);
        select(id);
      } catch (error) {
        refresh();
        throw error;
      }
    });
  return (
    <div className="plugin-stack">
      {!draftId ? (
        <label className="plugin-line">
          <span>{t("common.name")}</span>
          <input
            className="input plugin-grow"
            value={name}
            maxLength={128}
            onChange={(e) => setName(e.currentTarget.value)}
            disabled={busy}
          />
        </label>
      ) : null}
      {loading && !offline ? <span role="status">{t("common.loading")}</span> : null}
      {failed ? <PluginProblem reason="unavailable" refresh={retry} /> : null}
      {support && !scripts ? <span className="plugin-caption">{t("plugins.unsupportedScript")}</span> : null}
      {scripts ? (
        <WizardOptionGroup layout="grid" label={t("plugins.template")}>
          {(allTemplates ? choices : choices.slice(0, 4)).map((id) => (
            <WizardOptionCard
              compact
              key={id}
              selected={starter === id}
              title={t(
                id === "stagedTest" && support?.features.includes("staged-modules")
                  ? "plugins.stagedModules"
                  : `plugins.${id}`,
              )}
              disabled={busy}
              onSelect={() => {
                setStarter(id);
                const next = availableFormats(id, support);
                if (!next.includes(format)) setFormat(next[0] ?? "TS");
              }}
            />
          ))}
        </WizardOptionGroup>
      ) : null}
      {!allTemplates && choices.length > 4 ? (
        <button type="button" className="btn sm ghost" onClick={() => setAllTemplates(true)}>
          {t("tree.showMore")} <Icon name="plus" cls="xs" />
        </button>
      ) : null}
      {formats.length > 1 ? (
        <WizardOptionGroup layout="grid" label={t("plugins.sourceFormat")}>
          {formats.map((type) => (
            <WizardOptionCard
              compact
              key={type}
              selected={format === type}
              onSelect={() => setFormat(type)}
              title={type}
              disabled={busy}
            />
          ))}
        </WizardOptionGroup>
      ) : null}
      {starter === "compareModules" ? (
        <span className="plugin-caption">
          {t("plugins.explore")} · <code>plugin.tsx + page.tsx</code>
        </span>
      ) : starter === "offlineReport" || starter === "coverageTrend" ? (
        <span className="plugin-caption">{t(`plugins.${starter}Hint`, { explore: t("plugins.explore") })}</span>
      ) : starter === "changeReview" ? (
        <span className="plugin-caption">{t("plugins.changeReviewHint")}</span>
      ) : starter === "piReview" ? (
        <span className="plugin-caption">{t("plugins.piSeparate")}</span>
      ) : starter === "modelReview" ? (
        <span className="plugin-caption">{t("plugins.modelSeparate")}</span>
      ) : starter === "pullDraft" ? (
        <span className="plugin-caption">{t("plugins.pullSeparate")}</span>
      ) : starter === "pushBranch" ? (
        <span className="plugin-caption">{t("plugins.pushSeparate")}</span>
      ) : starter === "checkLayout" ? (
        <span className="plugin-caption">{t("plugins.measureHint")}</span>
      ) : starter === "stagedTest" ? (
        <span className="plugin-caption">
          {t(support?.features.includes("staged-modules") ? "plugins.testModulesHint" : "plugins.testHint")}
        </span>
      ) : starter === "finalLine" ? (
        <span className="plugin-caption">
          {t("plugins.selectedRead")} ·{" "}
          {t(support?.capabilities.includes("git.stage") ? "plugins.stageSeparate" : "plugins.editSeparate")}
        </span>
      ) : starter === "counter" ? (
        <span className="plugin-caption">TSX · {t("plugins.stateWrite")}</span>
      ) : format === "TSX" ? (
        <span className="plugin-caption">{t("plugins.privateScript")}</span>
      ) : null}
      {scripts ? (
        <button
          className="btn sm primary"
          type="button"
          disabled={offline || busy || !name.trim() || !formats.includes(format) || !choices.includes(starter)}
          onClick={create}
        >
          {t(
            draftId ? "plugins.savePreview" : starter === "dedupe" ? "plugins.newDraft" : "plugins.createFromTemplate",
          )}
        </button>
      ) : null}
      {!hub && !draftId && target.operator && !storeBuild && support?.features.includes("personal-github") ? (
        <PersonalSync key={target.id} target={target} select={select} refresh={refresh} disabled={offline || busy} />
      ) : null}
      {!hub && !draftId && target.operator && support?.features.includes("private-source-bundle") ? (
        <ImportSource target={target} disabled={offline || busy} select={select} />
      ) : null}
      {failure ? <PluginProblem reason={failure} refresh={refresh} /> : null}
    </div>
  );
}

function DraftDetails({
  target,
  id,
  agentId,
  followUp,
  openCopy,
  askAgent,
}: {
  askAgent?: ((draft: PluginDraft) => void) | undefined;
  target: PluginTarget;
  id: string;
  openCopy: (id: string) => void;
} & ConversationDrafts) {
  const t = useT();
  const overlays = useOverlays();
  const load = useCallback(
    (signal: AbortSignal) => target.api.draftActivity(target.workspaceId, id, signal, agentId),
    [target, id, agentId],
  );
  const { data, offline, readFailure, refresh } = usePluginProjection(
    target,
    `draft/${agentId ?? "private"}/${id}`,
    load,
    ({ events }, value) =>
      events.some(
        (e) => e.resourceId === id || e.resourceId === value.run?.runId || e.type === "plugin.access.changed",
      ),
  );
  const expiresAt = data?.proposal?.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setTimeout(refresh, Math.max(1000, expiresAt - Date.now() + 100));
    return () => clearTimeout(timer);
  }, [expiresAt, refresh]);
  if (!data?.draft && (!target.online || target.session.aborted))
    return <span role="status">{t("conn.reconnecting")}</span>;
  if (!data?.draft)
    return offline ? (
      <PluginProblem reason={readFailure ?? "offline"} refresh={refresh} />
    ) : (
      <span role="status">{t("common.loading")}</span>
    );
  if (agentId)
    return (
      <DraftCard
        conversation
        followUp={followUp}
        target={target}
        draft={data.draft}
        data={data}
        offline={offline}
        refresh={refresh}
        copyToLibrary={(initial) =>
          overlays.dialog(() => <PluginDrafts target={target} initial={initial} />, { title: t("plugins.drafts") })
        }
      />
    );
  if (!data.draft.revision)
    return (
      <StartDraft
        target={target}
        draftId={id}
        title={data.draft.title}
        select={openCopy}
        offline={offline}
        refresh={refresh}
      />
    );
  return (
    <DraftCard
      target={target}
      draft={data.draft}
      data={data}
      offline={offline}
      refresh={refresh}
      openCopy={openCopy}
      askAgent={askAgent}
    />
  );
}

export function PluginDrafts(props: Props) {
  const target = usePluginTarget(props.target.address);
  const [selected, setSelected] = useState<string | null>(props.initial ?? null);
  if (!target || !samePluginEditor(target, props.target)) return <PluginProblem reason="offline" />;
  // An installation links to one revision history. The originating conversation
  // and its index may no longer exist after the project has been removed.
  if (props.agentId && props.initial)
    return (
      <div className="plugin-stack plugin-dialog">
        <DraftDetails target={target} id={props.initial} agentId={props.agentId} openCopy={setSelected} />
      </div>
    );
  return (
    <DraftIndex
      target={target}
      agentId={props.agentId}
      followUp={props.followUp}
      selected={selected}
      setSelected={setSelected}
    />
  );
}

export function DraftIndex({
  hub = false,
  target,
  agentId,
  followUp,
  askAgent,
  selected,
  setSelected,
}: {
  hub?: boolean;
  target: PluginTarget;
  askAgent?: ((draft: PluginDraft) => void) | undefined;
  selected: string | null;
  setSelected: (value: string | null) => void;
} & ConversationDrafts) {
  const t = useT();
  const locale = useLocale();
  const { busy, failure, perform } = usePluginMutation();
  const load = useCallback(
    (signal: AbortSignal) =>
      agentId
        ? target.api.conversationDrafts(target.workspaceId, agentId, signal)
        : target.api.drafts(target.workspaceId, signal),
    [target, agentId],
  );
  const { data, offline, readFailure, refresh } = usePluginProjection(
    selected ? null : target,
    agentId ? `draft-index/${agentId}` : "draft-index",
    load,
    ({ events }) => events.some((e) => e.type === "plugin.draft.changed" || e.type === "plugin.access.changed"),
  );
  const overlays = useOverlays();
  const remove = (draftId: string, revision: number, title: string) =>
    void perform(async () => {
      if (
        !(await overlays.confirm({
          title,
          body: t("plugins.deleteDraft"),
          danger: true,
        }))
      )
        return;
      await sendPlugin(target, "plugin.draft.delete", {
        workspaceId: target.workspaceId,
        draftId,
        revision,
        ...(agentId ? { agentId } : {}),
      });
      forgetEditor(target, draftId);
      refresh();
    });
  return (
    <div className="plugin-stack plugin-dialog">
      {selected ? (
        <>
          <div className="plugin-line">
            <button type="button" className="btn sm" onClick={() => setSelected(null)}>
              <Icon name="back" cls="sm" />
              {t("shell.back")}
            </button>
          </div>
          <DraftDetails
            followUp={followUp}
            askAgent={askAgent}
            agentId={agentId}
            key={selected}
            id={selected}
            target={target}
            openCopy={setSelected}
          />
        </>
      ) : (
        <>
          {failure || offline ? (
            <PluginProblem
              reason={readFailure ?? failure ?? "offline"}
              refresh={target.online && !target.session.aborted ? refresh : undefined}
            />
          ) : null}
          {!data && !offline ? <span role="status">{t("common.loading")}</span> : null}
          {hub && data?.items.length === 0 ? (
            <div className="plugin-hub-empty" role="status">
              <span className="plugin-hub-emblem">
                <Icon name="edit" />
              </span>
              <strong>{t("plugins.emptyDrafts")}</strong>
            </div>
          ) : data?.items.length === 0 ? (
            <span>{t(agentId ? "plugins.noConversationDrafts" : "plugins.emptyDrafts")}</span>
          ) : null}
          {data?.items.map((d) => {
            const credit = d.sourceCredit ? pluginCreditLabel(t, d.sourceCredit) : "";
            const identity = [d.title, credit, pluginCopyId(d.draftId)].filter(Boolean).join(" · ");
            return (
              <div key={d.draftId} className="plugin-line plugin-draft-row">
                <div className="plugin-grow">
                  <strong dir="auto">{d.title}</strong>
                  {credit ? (
                    <div className="plugin-caption">
                      <bdi>{credit}</bdi>
                    </div>
                  ) : null}
                  <div className="plugin-caption">
                    {d.modifiedSinceImport ? <strong>{t("plugins.reviewLocal")} · </strong> : null}
                    {d.revision ? <>{t("plugins.revision", { n: d.revision.toLocaleString(locale) })} · </> : null}
                    <span className={d.status === "failed" ? "plugin-warning" : undefined}>
                      {d.progress ? progressText(t, d.progress) : stageText(t, d.status)}
                    </span>{" "}
                    · <code dir="ltr">{pluginCopyId(d.draftId)}</code>
                  </div>
                  {d.progress ? (
                    <div className="plugin-draft-row-progress" role="status" aria-live="polite">
                      <progress
                        max={d.progress.total}
                        value={d.progress.completed}
                        aria-label={progressText(t, d.progress)}
                      />
                      <span className="plugin-caption">
                        {d.progress.completed} / {d.progress.total}
                      </span>
                    </div>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="btn sm"
                  aria-label={`${t("shell.enterDest")} · ${identity}`}
                  onClick={() => setSelected(d.draftId)}
                  disabled={busy || offline}
                >
                  {t("shell.enterDest")}
                </button>
                <button
                  className="ibtn sm"
                  aria-label={`${t("common.delete")} · ${identity}`}
                  title={t("common.delete")}
                  type="button"
                  onClick={() => remove(d.draftId, d.revision, identity)}
                  disabled={busy || offline}
                >
                  <Icon name="trash" cls="xs" />
                </button>
              </div>
            );
          })}
          {!agentId && !hub ? (
            <DraftStarter target={target} select={setSelected} offline={offline || busy} refresh={refresh} />
          ) : null}
          {hub && !storeBuild && !agentId && target.operator && !target.remoteName ? (
            <DraftSync target={target} disabled={busy || offline} select={setSelected} refresh={refresh} />
          ) : null}
        </>
      )}
    </div>
  );
}

function DraftStarter(props: Parameters<typeof StartDraft>[0]) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  return (
    <Disclosure summary={t("plugins.newDraft")} open={expanded} onToggle={setExpanded}>
      {expanded ? <StartDraft {...props} /> : null}
    </Disclosure>
  );
}

function DraftSync(props: Parameters<typeof PersonalSync>[0]) {
  const { support } = useDraftSupport(props.target);
  return support?.features.includes("personal-github") ? (
    <div className="plugin-hub-sync">
      <PersonalSync {...props} />
    </div>
  ) : null;
}
