import { HostRequestError } from "@ramulus/client";
import {
  allowsTeamSelection,
  type ExecutorInfo,
  type TeamCommand,
  type TeamRuntime,
  type TeamTurn,
} from "@ramulus/core";
import { formatTime } from "@ramulus/i18n/runtime";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { useLocale, useT } from "../../i18n.tsx";
import { ExecMark, Icon } from "../../icons.tsx";
import { PersonalEntityLookup } from "../../model/ramulus-entities.ts";
import { useShell, useTabHidden } from "../../shell/context.ts";
import { useDeviceEnvironment } from "../../shell/environment.ts";
import { type DraftMaterial, revokeDraftMaterialUrls } from "../../state/draft-store.ts";
import { useUi } from "../../state/ui-store.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { EntityAvatar } from "../../ui/EntityAvatar.tsx";
import { ComposerView, draftPreviewText } from "../Composer.tsx";
import { PermissionButton, ProfileButton } from "../ComposerButtons.tsx";
import { ComposerDock, useComposerSurface } from "../ComposerSurface.tsx";
import { useComposerPicker, useComposerTriggerState } from "../ComposerTriggerPop.tsx";
import { canExpandDraft } from "../composer-keys.ts";
import { DraftPage, DraftWelcome } from "../DraftWelcome.tsx";
import { restoredMaterials } from "../EditFollowUp.tsx";
import type { ComposerEditorHandle } from "../LazyComposerEditor.tsx";
import { DiffView } from "../lazy-surfaces.ts";
import { ModelChip } from "../ModelPicker.tsx";
import { appendQuote, offerWithdrawnMessage, restoreWithdrawnText } from "../message-draft.ts";
import { composerGates } from "../model/composer.ts";
import { fileMentionToken } from "../model/mentions.ts";
import type { ScopedAttachmentReader } from "../rich/InlineImage.tsx";
import { MediaOverlays } from "../rich/MediaOverlays.tsx";
import type { ThreadSelectionQuote } from "../ThreadSelectionBar.tsx";
import {
  ConversationPage,
  useThreadFind,
  useThreadNavigation,
  useThreadReader,
  useThreadRows,
} from "../ThreadStage.tsx";
import { useFileTriggers } from "../use-composer-triggers.ts";
import { useComposerUploads } from "../use-composer-uploads.tsx";
import { useThreadSearch } from "../use-thread-search.ts";
import { useTeamAttribution, useTeamMessages } from "./attribution.tsx";
import { errorText } from "./error.ts";
import { teamFileHandoff, useTeamChanges, useTeamFileSearch, useTeamFiles } from "./files.ts";
import { teamProjectActions } from "./navigation.ts";
import {
  currentTeamGrant,
  type Draft,
  defaultTab,
  type TeamSession,
  teamTab,
  teamTarget,
  useTeamDirectory,
  useTeamSource,
  writableTeamDraft,
} from "./sessions.ts";
import { TeamFile } from "./TeamFiles.tsx";
import "./attribution.css";

export function TeamTab({ tabKey, paneId }: { tabKey: string; paneId?: string }) {
  const api = useShell(),
    t = useT(),
    locale = useLocale();
  const directory = useTeamDirectory(),
    source = useTeamSource(tabKey);
  const { workspace, file, id } = teamTarget(tabKey);
  const session = source?.session;
  const access = useTeamFiles(id, workspace, session);
  const hidden = useTabHidden();
  const current = session?.view.workspaces.find((ws) => ws.id === workspace);
  const destination = source && session?.view.workspaces.length && !workspace ? defaultTab(source) : null;
  useLayoutEffect(() => {
    if (destination) api.replaceKey(tabKey, destination);
  }, [api, tabKey, destination]);
  if (source?.connecting || destination)
    return (
      <div className="empty-note" role="status">
        <span className="spin" />
        {t("team.loading")}
      </div>
    );
  if (!source || !session || !current)
    return (
      <EmptyState
        scene="offline"
        surface="stage"
        title={
          source?.error
            ? errorText(t, source.error)
            : t(!source ? "team.denied" : !session ? "team.disconnected" : "team.noSpaces")
        }
        actions={
          <button
            type="button"
            className="btn"
            onClick={() => (source && !session ? directory.open(source.id) : api.openSettings("teams"))}
          >
            {t(source && !session ? "team.open" : "team.title")}
          </button>
        }
      />
    );
  const path = file ? session.paths.get(tabKey) : undefined;
  const area = session.diffs.get(tabKey);
  const view = session.view;
  const scopeKey = JSON.stringify([tabKey, view.authorityId, view.sharingRevision, view.level]);
  return (
    <PersonalEntityLookup value={false}>
      {source.offline && (
        <div className="notice att" role="status">
          {t("team.offline", { time: formatTime(view.expiresAt, locale) })}
        </div>
      )}
      {path && area && access?.gitDiff ? (
        <DiffView
          key={scopeKey}
          ws={teamTab(id, workspace)}
          path={path}
          area={area}
          hidden={hidden}
          {...(paneId ? { paneId } : {})}
          shared={{ access, live: !source.offline, add: teamFileHandoff(api, tabKey, session) }}
        />
      ) : file ? (
        path ? (
          <TeamFile
            offline={!!source.offline}
            tabKey={tabKey}
            key={scopeKey}
            path={path}
            workspace={workspace}
            session={session}
          />
        ) : (
          <div className="empty-note">
            <button type="button" className="btn" onClick={() => api.setRtab("files")}>
              {t("right.files")}
            </button>
          </div>
        )
      ) : (
        <MediaOverlays platform={api.platform} key={session.mediaScope}>
          <TeamSessionView
            key={scopeKey}
            paneId={paneId}
            tabKey={tabKey}
            session={session}
            offline={!!source.offline}
          />
        </MediaOverlays>
      )}
    </PersonalEntityLookup>
  );
}

function runnerExecutor({ executor, model, models }: TeamRuntime): ExecutorInfo {
  return {
    id: executor,
    name: executor,
    kind: "external",
    protocol: "team.v1",
    readiness: {
      status: "ready",
      version: null,
      binary: null,
      message: null,
      loginCommand: null,
      models: models.map(({ id, efforts }) => ({
        id,
        label: id,
        efforts: efforts ?? [],
        effortsKnown: true,
        defaultEffort: null,
        isDefault: id === model,
      })),
    },
    capabilities: {
      permissionRequests: true,
      permissionModes: ["ask"],
      questions: true,
      plans: false,
      cancel: true,
      steer: false,
      resume: true,
      fork: false,
      modelCatalog: true,
    },
  };
}

const empty: Draft = { text: "" };
const noMaterials: DraftMaterial[] = [];
function useTeamReader({ connection, mediaScope, lifetime }: TeamSession, workspace: string) {
  return useMemo<ScopedAttachmentReader>(
    () => ({
      scopeKey: mediaScope,
      readAttachment: (id, options) =>
        connection.readAttachment(workspace, id, {
          ...options,
          signal: options?.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal,
        }),
    }),
    [connection, mediaScope, lifetime, workspace],
  );
}
function TeamSessionView({
  paneId,
  tabKey,
  session,
  offline,
}: {
  tabKey: string;
  paneId: string | undefined;
  session: TeamSession;
  offline: boolean;
}) {
  const api = useShell(),
    t = useT();
  const hidden = useTabHidden();
  const focused = useUi((state) => !paneId || api.group(state, "workbench").focus === paneId);
  const { workspace, id, item } = teamTarget(tabKey);
  const { view, connection, drafts } = session;
  const reader = useTeamReader(session, workspace);
  const thread = view.threads.find((th) => th.workspaceId === workspace && th.threadId === item);
  const canWrite = view.level === "collaborate";
  useLayoutEffect(() => {
    if (!hidden && focused && (!item || thread)) session.lastDraft.set(workspace, tabKey);
  }, [session, workspace, tabKey, item, thread, hidden, focused]);
  const members = new Map(view.members.map((m) => [m.memberId, m.name]));
  const name = (id: string, raw = false) => {
    const value = members.get(id) ?? t("team.former");
    return !raw && id === view.memberId ? t("team.self", { name: value }) : value;
  };
  const historyPrompts = useMemo(
    () =>
      thread?.turns
        .filter(
          (turn) =>
            turn.authorMemberId === view.memberId &&
            turn.status !== "queued" &&
            !turn.attachmentOnly &&
            turn.text.trim(),
        )
        .map((turn) => turn.text)
        .reverse(),
    [thread?.turns, view.memberId],
  );
  const draft = useStore(
    drafts,
    useShallow((s) => {
      const { busy, error, unknown, opening } = s[tabKey] ?? empty;
      return { busy, error, unknown, opening };
    }),
  );
  const change = (patch: Partial<Draft>) => {
    if (session.lifetime.signal.aborted) return;
    drafts.setState((s) => ({ [tabKey]: { ...(s[tabKey] ?? empty), ...patch } }));
  };
  const active = thread?.turns.find((turn) => turn.status === "running" || turn.status === "stopping");
  const stoppable = active?.startedByMemberId === view.memberId ? active : null;
  const queued = !!active || thread?.turns.some((turn) => turn.status === "queued");
  const unknown = thread?.turns.some((turn) => turn.status === "unknown");
  const locked = !!(draft.busy || draft.unknown || offline);
  const env = useDeviceEnvironment();
  const { entries, conversation, byId, messages } = useTeamMessages(tabKey, thread?.turns);
  const readerState = useThreadReader({
    agentId: tabKey,
    ...(paneId ? { paneId } : {}),
    ready: !!thread || !item,
    pendingSend: !!draft.busy || !!active,
    windowTurns: conversation?.turns,
  });
  const { scroll, threadRef, enterAtLatest } = readerState;
  const rows = useThreadRows(tabKey, conversation, entries, scroll, messages);
  const find = useThreadFind();
  const { closeFind } = find;
  const { detachForNavigation } = scroll;
  // The turn rail and the inspector target the same loaded snapshot, including virtualized rows.
  const jumpToTurn = useCallback(
    (index: number) => {
      const turn = conversation?.turns[index - 1];
      const entry = turn && conversation?.items.find((item) => item.turnId === turn.id);
      if (!entry) return;
      closeFind();
      detachForNavigation();
      threadRef.current?.scrollToEntry(entry.id, { align: "start" });
    },
    [conversation, closeFind, detachForNavigation, threadRef],
  );
  useThreadNavigation(
    tabKey,
    paneId,
    find,
    useCallback(() => {
      closeFind();
      enterAtLatest();
    }, [closeFind, enterAtLatest]),
    useCallback(
      ({ turnIndex }) => {
        if (turnIndex != null) jumpToTurn(turnIndex);
      },
      [jumpToTurn],
    ),
  );
  const { findHits, activeFindEntryId, findMatchEntryIds } = useThreadSearch({
    find,
    entries,
    conversation,
    scroll,
    threadRef,
  });
  const attention = canWrite && stoppable?.requests.some((r) => r.kind === "permission");
  const editorRef = useRef<ComposerEditorHandle>(null);
  const currentDraft = () => writableTeamDraft(api, tabKey, session);
  // Share the in-flight command and receipt ID across splits, even if a tab is remounted.
  const submit = async (command?: TeamCommand): Promise<string | null> => {
    const current = drafts.getState()[tabKey] ?? empty;
    if (
      !canWrite ||
      !currentTeamGrant(api, id, session) ||
      current.busy ||
      offline ||
      (command ? !!current.unknown : !current.unknown)
    )
      return t("team.denied");
    const commandId = current.unknown?.id ?? crypto.randomUUID();
    const sent =
      current.unknown?.sent ??
      (command?.type === "agent.create" || command?.type === "agent.send" ? current.text : undefined);
    const removed =
      command?.type === "agent.followUp.withdraw"
        ? thread?.turns.find((turn) => turn.turnId === command.expectedTurnId)
        : undefined;
    const withdrawn = current.unknown?.withdrawn ?? (removed?.attachmentOnly ? "" : removed?.text);
    const refs = current.unknown?.refs ?? removed?.attachments;
    const opening =
      command?.type === "agent.create"
        ? {
            agentId: tabKey,
            commandId,
            text: command.text,
            startedAt: Date.now(),
            mentions: [],
            attachments: (current.materials ?? []).flatMap((m) =>
              (m.kind === "file" || m.kind === "image") && m.ref ? [m.ref] : [],
            ),
          }
        : current.opening;
    change({ busy: true, error: null, opening });
    try {
      const result = command ? await connection.command(command, commandId) : await connection.receipt(commandId);
      if (!currentTeamGrant(api, id, session)) return null;
      const latest = drafts.getState()[tabKey] ?? empty;
      if (sent !== undefined) revokeDraftMaterialUrls(latest.materials);
      drafts.setState({
        [tabKey]: {
          text: sent === latest.text ? "" : latest.text,
          ...(sent === undefined && latest.materials && { materials: latest.materials }),
        },
      });
      if (withdrawn !== undefined && currentDraft())
        offerWithdrawnMessage(api, () => {
          const draft = currentDraft();
          if (draft)
            change({
              text: withdrawn ? restoreWithdrawnText(draft.text, withdrawn) : draft.text,
              ...(refs?.length && { materials: [...(draft.materials ?? []), ...restoredMaterials(refs, workspace)] }),
            });
        });
      if (sent !== undefined) scroll.pinToLatest();
      if (!item) api.replaceKey(tabKey, teamTab(id, workspace, result.threadId));
      return null;
    } catch (error) {
      if (!currentTeamGrant(api, id, session)) return null;
      const uncertain = error instanceof HostRequestError && error.code === "team_unknown";
      change({
        busy: false,
        error,
        opening: undefined,
        ...(uncertain ? { unknown: { id: commandId, sent, withdrawn, refs } } : {}),
      });
      return errorText(t, error);
    }
  };
  const first = thread?.turns[0];
  const attribution = useTeamAttribution({
    name,
    threadId: item,
    memberId: canWrite ? view.memberId : null,
    byId,
    locked,
    send: submit,
    creatorId: first?.authorMemberId === thread?.createdByMemberId ? first?.turnId : undefined,
  });
  const notice = (
    <>
      {!!draft.error && (
        <div className="notice err" role="alert">
          {errorText(t, draft.error)}
          {draft.unknown && (
            <button type="button" className="btn sm" disabled={!!draft.busy || offline} onClick={() => void submit()}>
              {t("team.recover")}
            </button>
          )}
        </div>
      )}
      {!canWrite && (
        <div className="blocked-note">
          <Icon name="read" />
          {t("team.readHint")}
        </div>
      )}
    </>
  );
  const dock =
    canWrite && (!item || thread) && !unknown ? (
      <TeamComposer
        target={tabKey}
        session={session}
        onChange={(text) => change({ text })}
        editorRef={editorRef}
        historyPrompts={historyPrompts}
        notice={notice}
        onFind={find.openFind}
        offline={offline}
        queued={!!queued}
        stoppable={stoppable}
        submit={submit}
      />
    ) : (
      <ComposerDock target={tabKey}>{notice}</ComposerDock>
    );
  if (!item && canWrite) {
    const where = view.workspaces.find((ws) => ws.id === workspace)?.name ?? "";
    return (
      <DraftPage
        className="team-conv"
        opening={draft.opening && { prompt: draft.opening, reader, sending: true }}
        welcome={<DraftWelcome where={where} compact={env.formFactor === "phone"} />}
        composer={dock}
      />
    );
  }
  const onAddToChat = ({ text }: ThreadSelectionQuote, note?: string) => {
    const current = currentDraft();
    if (!current) return;
    change({ text: appendQuote(current.text, text, note) });
    requestAnimationFrame(() => editorRef.current?.focus());
  };
  return (
    <ConversationPage
      reader={readerState}
      rows={rows}
      actions={thread ? { threadId: tabKey, paneId, attachmentReader: reader, ...attribution } : null}
      meta={{ activeFindEntryId, findMatchEntryIds }}
      navigation={conversation ? { scope: tabKey, conversation, live: false, hidden, onJump: jumpToTurn } : null}
      className="team-conv"
      ready={!!thread || !item}
      executing={!!active}
      search={{ find, count: findHits.length }}
      jump={{ attention: !!attention }}
      selection={
        canWrite && thread && !unknown
          ? {
              disabled: !!draft.busy || !!draft.unknown,
              onAddToChat,
            }
          : undefined
      }
      dock={dock}
    >
      {thread ? (
        thread.turns[0]?.authorMemberId !== thread.createdByMemberId && (
          <div className="team-author">
            <EntityAvatar seed={thread.createdByMemberId} name={name(thread.createdByMemberId, true)} size="sm" />
            {t("team.by", { name: name(thread.createdByMemberId) })}
          </div>
        )
      ) : (
        <EmptyState
          scene="conversation"
          surface="stage"
          title={t(item ? "team.threadPending" : "team.noThreads")}
          actions={
            !item && !canWrite ? (
              <button type="button" className="btn" onClick={() => api.setRtab("files")}>
                <Icon name="folder" cls="sm" />
                {t("right.files")}
              </button>
            ) : null
          }
        />
      )}
    </ConversationPage>
  );
}

// Keep the mutable draft subscription below the transcript, including in split panes.
function TeamComposer({
  target,
  session,
  onChange,
  editorRef,
  historyPrompts,
  notice,
  onFind,
  offline,
  queued,
  stoppable,
  submit,
}: {
  target: string;
  session: TeamSession;
  onChange: (text: string) => void;
  editorRef: React.RefObject<ComposerEditorHandle | null>;
  historyPrompts: readonly string[] | undefined;
  notice: React.ReactNode;
  onFind: () => void;
  offline: boolean;
  queued: boolean;
  stoppable: TeamTurn | null | undefined;
  submit: (command: TeamCommand) => Promise<string | null>;
}) {
  const t = useT(),
    api = useShell();
  const source = useTeamSource(target);
  const hidden = useTabHidden();
  const draft = useStore(session.drafts, (s) => s[target] ?? empty);
  const { id, item, workspace } = teamTarget(target);
  const runtime = session.view.runtime;
  const exec = useMemo(() => (runtime?.models.length ? runnerExecutor(runtime) : null), [runtime]);
  const preferred = useStore(session.selections, (state) => state[workspace]);
  const selection = runtime && preferred && allowsTeamSelection(runtime, preferred) ? preferred : undefined;
  const start = !item;
  const materials = draft.opening ? noMaterials : (draft.materials ?? noMaterials);
  const surface = useComposerSurface({ editorRef, fold: !start && !materials.length, getText: () => draft.text });
  const { setPreviewMode } = surface;
  const disabled = !!draft.busy || !!draft.unknown;
  const locked = disabled || offline;
  const text = draftPreviewText(draft.text, materials);
  const tooLong = text.length > 32000;
  const supportsUploads = !!session.view.capabilities?.attachments;
  const reader = useTeamReader(session, workspace);
  const { drafts, connection, lifetime, uploads } = session;
  const temporary = useMemo(
    () => ({
      get current() {
        return drafts.getState()[target]?.materials ?? noMaterials;
      },
    }),
    [drafts, target],
  );
  const updateMaterials = useCallback(
    (update: (list: DraftMaterial[]) => DraftMaterial[]) => {
      if (lifetime.signal.aborted) return;
      drafts.setState((state) => {
        const value = state[target] ?? empty;
        if (value.busy || value.unknown) return state;
        const list = value.materials ?? noMaterials;
        const next = update(list);
        revokeDraftMaterialUrls(list.filter((mat) => !next.some((item) => item.id === mat.id)));
        return { [target]: { ...value, materials: next } };
      });
    },
    [drafts, lifetime, target],
  );
  const gates = composerGates(exec ?? undefined, { running: queued });
  const shared = useMemo(
    () => ({
      files: uploads,
      connected: () => !lifetime.signal.aborted,
      client: {
        uploadAttachment: (
          ws: string,
          payload: Parameters<typeof connection.uploadAttachment>[1],
          signal?: AbortSignal,
        ) =>
          connection.uploadAttachment(
            ws,
            payload,
            signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal,
          ),
      },
    }),
    [connection, lifetime, uploads],
  );
  const uploadControls = useComposerUploads({
    target,
    workspaceId: workspace,
    gates,
    live: supportsUploads && !offline,
    materials,
    updateMaterials,
    temporary,
    locked: disabled || !supportsUploads,
    shared,
  });
  const ids = materials.flatMap((m) =>
    (m.kind === "file" || m.kind === "image") && m.status === "ready" && m.ref ? [m.ref.id] : [],
  );
  const hasPayload = !!text || materials.length > 0;
  const valid =
    hasPayload &&
    !tooLong &&
    ids.length === materials.filter((m) => m.kind !== "snippet").length &&
    (!ids.length || supportsUploads);
  const send = () => {
    if (!valid || locked) return;
    const content = { text, ...(selection && { selection }), ...(ids.length && { attachmentIds: ids }) };
    void submit(
      item
        ? { type: "agent.send", threadId: item, ...content }
        : { type: "agent.create", workspaceId: workspace, ...content },
    );
  };
  useEffect(() => {
    if (!draft.text) setPreviewMode(false);
  }, [draft.text, setPreviewMode]);
  const state = useComposerTriggerState();
  const { trigger, setTrigger } = state;
  const search = useTeamFileSearch(target, session, !hidden && trigger?.kind === "@", !offline);
  const access = useTeamFiles(id, workspace, session);
  const changes = useTeamChanges(access, !hidden && trigger?.kind === "#", !offline);
  const changePicker = trigger?.kind === "#";
  const candidates = useFileTriggers(trigger, t, search.files, changes.data?.files);

  const picker = useComposerPicker(state, surface, {
    ...candidates,
    tabs: access?.changes ? ["@", "#"] : ["@"],
    branchName: changes.data?.branch,
    headingLabel: t("composer.mentionFiles"),
    disabled,
    filesLoaded: search.files !== null || !!search.error,
    changesLoaded: !!changes.data,
    fileSearchError: changePicker ? changes.error : search.error,
    fileSearchLive: !offline,
    onRetryFiles: changePicker ? () => void changes.refresh() : search.retry,
    virtualKb: surface.isVirtualKb,
    onSelect: (candidate) => {
      if (!trigger || disabled || candidate.kind !== "file") return;
      // File mentions remain relative text within this grant.
      editorRef.current?.insertText(`${candidate.token} `, { from: trigger.from, to: trigger.to });
      setTrigger(null);
    },
  });
  const audience = {
    id: "audience",
    label: t("team.sharedShort"),
    detail: t("team.history"),
    icon: "lock" as const,
    run: () => api.overlays.toast(t("team.history")),
  };
  return (
    <ComposerView
      owner={{ target, workspaceId: workspace }}
      materials={materials}
      updateMaterials={updateMaterials}
      uploads={uploadControls}
      gates={gates}
      tools={{ changes: access?.changes === true }}
      triggers={state}
      reader={reader}
      allowUploads={supportsUploads}
      running={queued}
      previewText={draft.text}
      drop={{
        resolveMention: (key) => {
          const ref = teamTarget(key);
          const path = session.paths.get(key);
          if (
            !path ||
            !ref.file ||
            ref.workspace !== workspace ||
            ref.id !== source?.id ||
            !writableTeamDraft(api, target, session)
          )
            return null;
          return { kind: "file", ref: path, label: path.split("/").at(-1) ?? path, token: fileMentionToken(path) };
        },
        insertMention: ({ token }) => {
          setPreviewMode(false);
          editorRef.current?.insertText(`${draft.text && !/\s$/.test(draft.text) ? " " : ""}${token} `);
        },
      }}
      above={notice}
      surface={surface}
      blocked={disabled}
      newDraft={start}
      start={start}
      hasText={!!text}
      banner={tooLong || !!draft.error}
      canExpand={canExpandDraft(draft.text)}
      picker={picker}
      input={{
        historyPrompts,
        placeholder: start ? t("team.new") : undefined,
        value: draft.opening ? "" : draft.text,
        onChange,
        onSend: send,
      }}
      toolbar={{
        onFind: start ? undefined : onFind,
        insert: [audience],
        permission: (
          <PermissionButton data-tip={audience.detail} aria-label={audience.detail} onClick={audience.run}>
            <Icon name={audience.icon} />
          </PermissionButton>
        ),
        executor: source && (
          <>
            <ProfileButton
              label={runtime?.executor ?? source.host.name}
              data-tip={t("project.openWorkspace")}
              aria-label={`${source.team} · ${source.host.name} · ${t("project.openWorkspace")}`}
              onClick={(event) =>
                api.overlays.menu(event.currentTarget, teamProjectActions(api, source).menu(), { align: "end" })
              }
            >
              {runtime ? <ExecMark executor={runtime.executor} /> : <Icon name="server" cls="sm" />}
            </ProfileButton>
            {runtime && exec && (
              <ModelChip
                fixedCatalog
                allowNativeDefault={runtime.model === null}
                scopedCatalog
                key={JSON.stringify(runtime)}
                workspaceId={teamTab(source.id, workspace)}
                exec={exec}
                modelId={selection?.model ?? runtime.model}
                effort={selection?.effort ?? null}
                onPick={({ model, effort }) => {
                  const live = currentTeamGrant(api, source.id, session);
                  if (!live?.view.runtime || live.view.level !== "collaborate") return;
                  const next = model ? { model, ...(effort && { effort }) } : undefined;
                  if (next && !allowsTeamSelection(live.view.runtime, next)) return;
                  session.selections.setState({ [workspace]: next });
                }}
              />
            )}
          </>
        ),
        submit: {
          hasPayload,
          sending: !!draft.busy,
          mode: queued ? "queue" : undefined,
          startLabel: start ? t("composer.start") : undefined,
          label: t(queued ? "team.queue" : "team.send"),
          tip: start ? t("composer.start") : undefined,
          disabled: !valid || locked,
        },
        stop: stoppable
          ? {
              stopping: stoppable.status === "stopping",
              disabled: locked,
              label: t(stoppable.status === "stopping" ? "team.stopping" : "team.stop"),
              run: () => void submit({ type: "agent.stop", threadId: item, expectedTurnId: stoppable.turnId }),
            }
          : undefined,
      }}
    >
      {tooLong && (
        <div className="blocked-note err" role="alert">
          {t("team.tooLong")}
        </div>
      )}
    </ComposerView>
  );
}
