import type { ExecutorInfo, Mention } from "@ramulus/core";
import { type RefObject, useEffect, useRef } from "react";
import { useEnsureDeferredSnapshot, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { useWorkspaceFiles } from "../model/workspace-files.ts";
import { useShell } from "../shell/context.ts";
import { useDeviceEnvironment } from "../shell/environment.ts";
import { useComposerPicker, useComposerTriggerState } from "./ComposerTriggerPop.tsx";
import type { ComposerEditorHandle, ComposerTrigger } from "./LazyComposerEditor.tsx";
import { fileMentions } from "./model/mentions.ts";
import { type TriggerCandidate, useComposerTriggers, useOpenFilePaths } from "./use-composer-triggers.ts";
import { useSlashCommands } from "./use-slash-commands.ts";

// A queued message can reference resources and skills. Saving it must never
// execute a conversation command, even at the start of the first line.
export function useQueueCompletions(
  editor: RefObject<ComposerEditorHandle | null>,
  workspaceId: string,
  agentId: string,
  exec: ExecutorInfo | undefined,
  enabled: boolean,
  onMention: () => void,
) {
  const api = useShell();
  const t = useT();
  const env = useDeviceEnvironment();
  const box = useRef<HTMLFormElement>(null);
  const state = useComposerTriggerState();
  const { trigger, setTrigger } = state;
  const at = trigger?.kind === "@";
  const slashOpen = trigger?.kind === "/";
  const workspace = useHostTree((s) => s.workspaces.find((w) => w.id === workspaceId));
  const git = Boolean(workspace?.git && !workspace.unavailable);
  const search = useWorkspaceFiles(workspaceId, at);
  const showChanges = git && (at || trigger?.kind === "#");
  const changes = useHostTree(showChanges ? (s) => s.changesByWorkspace[workspaceId] : null);
  useEffect(() => {
    if (!showChanges || !search.live) return;
    // Try once per opening or reconnect. A failed read must not trigger a retry loop.
    const current = api.host.getState().changesByWorkspace[workspaceId];
    if (!current?.data && !current?.pending) void api.host.loadWorkspaceChanges?.(workspaceId);
  }, [api.host, workspaceId, showChanges, search.live]);
  useEnsureDeferredSnapshot(slashOpen, "library");
  const slash = useSlashCommands(workspaceId, exec?.id, agentId, exec, slashOpen);
  const { sections, flat, totalAvailable } = useComposerTriggers({
    trigger: trigger && { ...trigger, atStart: false },
    t,
    workspaceId,
    currentAgentId: agentId,
    exec,
    currentWsObj: workspace,
    files: at ? search.files : null,
    openFilePaths: useOpenFilePaths(workspaceId, at),
    gitChangedFiles: changes?.data?.files ?? [],
    allAgents: useHostTree(at ? (s) => s.agents : null) ?? [],
    allExecutors: useHostTree(at ? (s) => s.executors : null) ?? [],
    allWorkspaces: useHostTree(at ? (s) => s.workspaces : null) ?? [],
    allTerminals: useHostTree(at ? (s) => s.terminals : null),
    allBrowserSessions: useHostTree(at ? (s) => s.browserSessions : null),
    allComputerSessions: useHostTree(at ? (s) => s.computerSessions : null),
    slashCommands: slash.commands,
    // Inserting a reference does not run the action in the current turn.
    running: false,
    hasConversation: true,
  });
  const close = () => setTrigger(null);
  const select = (item: TriggerCandidate) => {
    if (!trigger || item.disabledReason) return;
    editor.current?.insertToken(
      {
        kind: item.kind,
        label: item.label,
        ref: item.ref,
        token: item.token,
        ...(item.invokeText ? { invokeText: item.invokeText } : {}),
        ...(item.gitStatus ? { gitStatus: item.gitStatus } : {}),
      },
      { from: trigger.from, to: trigger.to },
    );
    close();
  };
  const picker = useComposerPicker(
    state,
    { box, editorRef: editor },
    {
      sections,
      flat,
      totalAvailable,
      tabs: git ? ["@", "/", "#"] : ["@", "/"],
      exec,
      branchName: workspace?.branch,
      filesLoaded: search.files !== null,
      fileSearchLive: search.live,
      fileSearchError: search.error,
      onRetryFiles: search.retry,
      slashSyncing: slash.syncing,
      slashProbeError: slash.probeError,
      onRefreshSlash: slash.forceRefresh,
      virtualKb: env.input.keyboardMode === "virtual",
      onSelect: select,
      onMention,
      disabled: false,
    },
  );
  const mentions = (text: string, tokens: Mention[]) => {
    const host = api.host.getState();
    const parsed = fileMentions(
      text,
      search.files,
      host.agents,
      host.workspaces,
      slash.commands
        .filter((c) => c.behavior === "insert_chip")
        .map((c) => ({
          name: c.name,
          ...(c.displayName ? { title: c.displayName } : {}),
          ...(c.invokeText ? { invokeText: c.invokeText } : {}),
        })),
    );
    const all = new Map([...parsed, ...tokens].map((m) => [`${m.kind}:${m.ref}`, m]));
    return [...all.values()];
  };

  return {
    close,
    git,
    workspace,
    mentions,
    live: search.live,
    box,
    menuItem: picker.menuItem,
    mention: picker.mention,
    input: {
      ...picker.input,
      onTriggerChange: (next: ComposerTrigger | null) => picker.input.onTriggerChange(enabled ? next : null),
    },
    popup: enabled && picker.popup,
  };
}
