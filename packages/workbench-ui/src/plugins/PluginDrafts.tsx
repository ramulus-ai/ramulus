import type { PluginDraftProgress, PluginSupport } from "@ramulus/core";
import { useCallback, useEffect, useState } from "react";
import { type T, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { WizardOptionCard, WizardOptionGroup } from "../ui/Wizard.tsx";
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

import { forgetEditor, saveSource } from "./DraftSource.tsx";
import { PersonalSync } from "./PersonalSync.tsx";
import { PluginProblem } from "./PluginView.tsx";
import { ImportSource, OpenPlugins } from "./SourceTransfer.tsx";

import { availableFormats, type SourceFormat, type Starter, starterSource, supportsChangeReview } from "./templates.ts";

type Props = { target: PluginTarget; initial?: string; agentId?: string | undefined; gallery?: boolean };
function StartDraft({
  target,
  draftId,
  title,
  select,
  offline,
  refresh,
}: {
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
  const [support, setSupport] = useState<PluginSupport | null>(null);
  const scripts = support?.entries.includes("script");
  const choices: Starter[] = scripts ? ["dedupe", "ranking", "changeCount"] : [];
  if (supportsChangeReview(support)) choices.push("changeReview");
  if (scripts && support?.capabilities.includes("state.write")) choices.push("counter");
  if (scripts && support?.capabilities.includes("workspace.patch.apply")) choices.push("finalLine");
  if (scripts && support?.capabilities.includes("model.request")) choices.push("modelReview");
  if (scripts && support?.features.includes("pi-review") && support.capabilities.includes("agent.delegate"))
    choices.push("piReview");
  if (scripts && support?.capabilities.includes("task.run")) choices.push("stagedTest");
  if (scripts && support?.capabilities.includes("git.pr.draft")) choices.push("pullDraft");
  const formats = availableFormats(starter, support);
  useEffect(() => {
    setSupport(null);
    const controller = new AbortController();
    const signal = AbortSignal.any([target.session, controller.signal]);
    void target.api.capabilities(signal).then(
      (support) => {
        if (!signal.aborted) setSupport(support);
      },
      () => {
        if (!signal.aborted) setSupport(null);
      },
    );
    return () => controller.abort();
  }, [target.api, target.session]);
  const [customName, setName] = useState<string | null>(title ?? null);
  const name = customName ?? t(`plugins.${starter}`);
  const create = () =>
    void perform(async () => {
      const id =
        draftId ??
        (await sendPlugin(target, "plugin.draft.create", { workspaceId: target.workspaceId, title: name.trim() }))
          .draftId;
      if (!id) throw Error("outcome_unknown");
      const source = starterSource(starter, format, name.trim(), {
        tests: t("plugins.includeTests"),
        area: t("plugins.stageFilter"),
        add: t("plugins.increment"),
      });
      try {
        await saveSource(target, id, 0, starter === "dedupe" ? "dedupe.ts" : `plugin.${format.toLowerCase()}`, source);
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
      {support && !scripts ? <span className="plugin-caption">{t("plugins.unsupportedScript")}</span> : null}
      {scripts ? (
        <WizardOptionGroup layout="grid" label={t("plugins.template")}>
          {choices.map((id) => (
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
      {starter === "changeReview" ? (
        <span className="plugin-caption">{t("plugins.changeReviewHint")}</span>
      ) : starter === "piReview" ? (
        <span className="plugin-caption">{t("plugins.piSeparate")}</span>
      ) : starter === "modelReview" ? (
        <span className="plugin-caption">{t("plugins.modelSeparate")}</span>
      ) : starter === "pullDraft" ? (
        <span className="plugin-caption">{t("plugins.pullSeparate")}</span>
      ) : starter === "stagedTest" ? (
        <span className="plugin-caption">
          {t(support?.features.includes("staged-modules") ? "plugins.testModulesHint" : "plugins.testHint")}
        </span>
      ) : starter === "finalLine" ? (
        <span className="plugin-caption">
          {t("plugins.selectedRead")} · {t("plugins.editSeparate")}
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
      {!draftId && target.operator && !storeBuild && support?.features.includes("personal-github") ? (
        <PersonalSync key={target.id} target={target} select={select} refresh={refresh} disabled={offline || busy} />
      ) : null}
      {!draftId && target.operator && support?.features.includes("private-source-bundle") ? (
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
  openCopy,
}: {
  target: PluginTarget;
  id: string;
  agentId?: string | undefined;
  openCopy: (id: string) => void;
}) {
  const t = useT();
  const overlays = useOverlays();
  const load = useCallback(
    (signal: AbortSignal) => target.api.draftActivity(target.workspaceId, id, signal, agentId),
    [target, id, agentId],
  );
  const { data, offline, refresh } = usePluginProjection(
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
  if (!data?.draft && !target.online) return <span role="status">{t("conn.reconnecting")}</span>;
  if (!data?.draft)
    return offline ? (
      <PluginProblem reason="unavailable" refresh={refresh} />
    ) : (
      <span role="status">{t("common.loading")}</span>
    );
  if (agentId)
    return (
      <DraftCard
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
    <DraftCard target={target} draft={data.draft} data={data} offline={offline} refresh={refresh} openCopy={openCopy} />
  );
}

export function PluginDrafts(props: Props) {
  const target = usePluginTarget(props.target.address);
  const [selected, setSelected] = useState<string | null>(props.initial ?? null);
  if (!target || !samePluginEditor(target, props.target)) return <PluginProblem reason="offline" />;
  if (!storeBuild && target.operator && !props.agentId && props.gallery && !selected)
    return <OpenPlugins target={target} select={setSelected} />;
  return <DraftIndex target={target} agentId={props.agentId} selected={selected} setSelected={setSelected} />;
}

function DraftIndex({
  target,
  agentId,
  selected,
  setSelected,
}: {
  target: PluginTarget;
  agentId?: string | undefined;
  selected: string | null;
  setSelected: (value: string | null) => void;
}) {
  const t = useT();
  const { busy, failure, perform } = usePluginMutation();
  const load = useCallback(
    (signal: AbortSignal) =>
      agentId
        ? target.api.conversationDrafts(target.workspaceId, agentId, signal)
        : target.api.drafts(target.workspaceId, signal),
    [target, agentId],
  );
  const { data, offline, refresh } = usePluginProjection(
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
          title: `${title} · ${draftId.slice(-6)}`,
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
          <DraftDetails agentId={agentId} key={selected} id={selected} target={target} openCopy={setSelected} />
        </>
      ) : (
        <>
          {!agentId ? (
            <StartDraft target={target} select={setSelected} offline={offline || busy} refresh={refresh} />
          ) : null}
          {failure || offline ? <PluginProblem reason={failure ?? "offline"} refresh={refresh} /> : null}
          {!data && !offline ? <span role="status">{t("common.loading")}</span> : null}
          {data?.items.length === 0 ? (
            <span>{t(agentId ? "plugins.noConversationDrafts" : "plugins.emptyDrafts")}</span>
          ) : null}
          {data?.items.map((d) => (
            <div key={d.draftId} className="plugin-line plugin-draft-row">
              <div className="plugin-grow">
                <strong dir="auto">{d.title}</strong>
                <div className="plugin-caption">
                  <code dir="ltr">{d.draftId.slice(-6)}</code> ·{" "}
                  <span className={d.status === "failed" ? "plugin-warning" : undefined}>
                    {d.progress ? progressText(t, d.progress) : stageText(t, d.status)}
                  </span>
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
                aria-label={`${t("shell.enterDest")} · ${d.title} · ${d.draftId.slice(-6)}`}
                onClick={() => setSelected(d.draftId)}
                disabled={busy || offline}
              >
                {t("shell.enterDest")}
              </button>
              <button
                className="ibtn sm"
                aria-label={`${t("common.delete")} · ${d.title} · ${d.draftId.slice(-6)}`}
                title={t("common.delete")}
                type="button"
                onClick={() => remove(d.draftId, d.revision, d.title)}
                disabled={busy || offline}
              >
                <Icon name="trash" cls="xs" />
              </button>
            </div>
          ))}
        </>
      )}
    </div>
  );
}
