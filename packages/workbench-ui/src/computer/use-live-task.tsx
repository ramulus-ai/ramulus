import { type ComputerClient, newCommandId } from "@ramulus/client";
import type { ComputerLiveRunnerStatus, ComputerSession } from "@ramulus/core";
import { useLayoutEffect, useRef, useState } from "react";
import { useComputerDestStore } from "../destinations/computer/store.ts";
import { formatUserError } from "../errors.ts";
import { runCommand, useConversation, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { agentKey, computerKey } from "../workbench/keys.ts";
import { openComputerWizard } from "./ComputerWizard.tsx";

type TaskContext = {
  session: ComputerSession | null | undefined;
  hostName?: string | null | undefined;
  computer: ComputerClient;
  loop: ComputerLiveRunnerStatus | null;
  enabled: boolean;
  compact: boolean;
  onStatus(status: ComputerLiveRunnerStatus): void;
};

/** Draft and receipt recovery stay in memory and belong to one Live run.
 * Never feed a dictated instruction to the remote keyboard. */
export function useLiveTask({ session, hostName, computer, loop, enabled, compact, onStatus }: TaskContext) {
  const api = useShell();
  const t = useT();
  const id = session?.id;
  const workspaceId = session?.workspaceId;
  const run = loop?.sessionId === id && loop?.running ? loop.liveRunId : undefined;
  const active = Boolean(
    run &&
      session?.mode === "live" &&
      enabled &&
      !session.preempted &&
      loop?.state !== "paused" &&
      loop?.state !== "error" &&
      loop?.state !== "connecting",
  );
  const standard = loop?.effectiveProvider === "standard_agent";
  const draft = useComputerDestStore((s) => (id ? s.liveDrafts[id] : undefined));
  const template = draft && draft.workspaceId === workspaceId ? draft : null;
  const [picked, setPicked] = useState<string | null>(null);
  const [accepted, setAccepted] = useState<{ agentId: string; turnId?: string; at: number } | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [open, setOpen] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const current = useRef(run);
  const pending = useRef<string | null>(null);
  const retry = useRef<{ id: string; key: string } | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const agents = useHostTree((s) => (standard ? s.agents : null));
  const bound = session?.agentId ?? accepted?.agentId;
  const selected = standard ? (bound ?? picked) : null;
  const agent = agents?.find(
    (a) => a.id === selected && a.workspaceId === workspaceId && !a.archived && !a.nativeSubagent,
  );
  const executor = agent?.executor ?? (!selected ? template?.executor : undefined);
  const executorInfo = useHostTree((s) =>
    standard && workspaceId && executor
      ? (api.host.executorsForWorkspace?.(workspaceId) ?? s.executors).find((item) => item.id === executor)
      : undefined,
  );
  const unavailable = Boolean(executor && (!executorInfo || executorInfo.capabilities.imageInput !== true));
  const missing = !!selected && !agent;
  const model = standard
    ? [agent ? (agent.model ?? agent.executor) : (template?.model ?? executor), agent ? agent.effort : template?.effort]
        .filter(Boolean)
        .join(" · ")
    : loop?.model;
  const ready =
    active && (standard ? Boolean((agent || (!selected && template)) && !unavailable) : !!computer.sendLiveInstruction);
  const conversation = useConversation(accepted && standard && active ? accepted.agentId : null);
  const message =
    accepted &&
    conversation?.items.findLast(
      (item) =>
        item.kind === "agent_message" &&
        !item.subagentId &&
        (accepted.turnId ? item.turnId === accepted.turnId : item.createdAt >= accepted.at),
    );
  const reply = message?.kind === "agent_message" ? message.text.trim().slice(-2000) : null;
  useLayoutEffect(() => {
    current.current = run;
    pending.current = null;
    retry.current = null;
    setPicked(null);
    setAccepted(null);
    setText("");
    setError("");
    setBusy(false);
    setOpen(null);
    return () => {
      current.current = undefined;
    };
  }, [run]);

  const submit = async (raw: string) => {
    const instruction = raw.trim();
    if (!instruction || !run || !id || current.current !== run || !active) return false;
    if (!ready || pending.current) {
      // Keep the correction visible if the transport is still acknowledging
      // the previous turn. Never replay it into a later run.
      setText((previous) => [previous, instruction].filter(Boolean).join(" ").slice(-4000));
      setOpen(true);
      return false;
    }
    const key = JSON.stringify([run, selected, instruction]);
    const commandId = retry.current?.key === key ? retry.current.id : newCommandId();
    pending.current = commandId;
    setBusy(true);
    setError("");
    const at = Date.now();
    try {
      if (standard) {
        const context = { computerSessionId: id, computerLiveRunId: run, text: instruction, mentions: [] };
        const result = agent
          ? await runCommand(api.host, "agent.send", { ...context, agentId: agent.id, mode: "steer" }, commandId)
          : template
            ? await runCommand(
                api.host,
                "agent.create",
                { ...template, ...context, guidanceScenario: "computer_live" },
                commandId,
              )
            : null;
        if (current.current !== run) return false;
        if (!result || result.receipt?.status !== "accepted") {
          if (result?.receipt && result.receipt.error?.code !== "outcome_unknown") retry.current = null;
          else retry.current = { id: commandId, key };
          throw new Error(
            retry.current?.key === key ? t("computer.liveTask.unknown") : (result?.error ?? t("host.operation.failed")),
          );
        }
        const agentId = result.receipt.result?.agentId ?? agent?.id;
        if (agentId) {
          const turnId = result.receipt.result?.turnId;
          setAccepted((previous) => ({
            agentId,
            at,
            ...(turnId
              ? { turnId }
              : previous?.agentId === agentId && previous.turnId
                ? { turnId: previous.turnId }
                : {}),
          }));
          useComputerDestStore.getState().setLiveDraft(id, null);
          void api.host.loadConversation(agentId, { silent: true, reuseCurrent: true }).catch(() => {});
        }
      } else {
        if (!computer.sendLiveInstruction) return false;
        retry.current = { id: commandId, key };
        const next = await computer.sendLiveInstruction(id, { liveRunId: run, commandId, text: instruction });
        if (current.current !== run) return false;
        onStatus(next);
      }
      retry.current = null;
      setText((previous) => (previous.trim() === instruction ? "" : previous));
      setOpen(false);
      return true;
    } catch (err) {
      if (current.current === run) {
        setText((previous) => previous || instruction);
        setError(formatUserError(err, t));
        setOpen(true);
      }
      return false;
    } finally {
      if (pending.current === commandId) {
        pending.current = null;
        setBusy(false);
      }
    }
  };

  function selectAgent(anchor: HTMLElement) {
    const available = workspaceId
      ? (api.host.executorsForWorkspace?.(workspaceId) ?? api.host.getState().executors)
      : [];
    const choices = (agents ?? []).filter(
      (a) =>
        a.workspaceId === workspaceId &&
        !a.archived &&
        !a.nativeSubagent &&
        available.some((exec) => exec.id === a.executor && exec.capabilities.imageInput === true),
    );
    api.overlays.menu(
      anchor,
      [
        ...choices.map((a) => ({
          label: a.title,
          checked: a.id === selected,
          run: () => {
            if (bound && id && workspaceId) {
              // Rebinding a previously authorized task requires fresh consent.
              // Leave the previous conversation untouched if the picker is cancelled.
              openComputerWizard(api, {
                liveSubMode: "guide",
                workspaceId,
                agentId: a.id,
                hostKey: api.host.directory?.sourceForWorkspace(workspaceId)?.key ?? null,
                onOpened: (next) => {
                  if (current.current === run)
                    void computer
                      .stopLiveLoop?.(id)
                      .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
                  api.openTab(computerKey(next.id), { dest: "workbench" });
                },
              });
              return;
            }
            setPicked(a.id);
            setError("");
          },
        })),
        {
          label: t("computer.copilot.newAgent"),
          icon: "edit" as const,
          run: () => api.actions.newAgent(workspaceId ?? null),
        },
      ],
      { align: "start" },
    );
  }
  function toggle() {
    if (!expanded) requestAnimationFrame(() => field.current?.focus());
    setOpen(!expanded);
  }
  const scope = [hostName, session?.target.label].filter(Boolean).join(" · ");
  const explanation = !run
    ? t("computer.liveTask.update")
    : standard
      ? unavailable
        ? t("computer.liveTask.unsupported")
        : t("computer.liveTask.saved")
      : t("computer.liveBar.tierRealtime");
  const degraded = loop?.degradedReason;
  const fallback =
    degraded === "realtime_connect_failed_using_standard_mode" ||
    degraded === "realtime_direct_disabled_by_policy" ||
    (standard && loop?.requestedProvider !== "auto" && loop?.requestedProvider !== "standard_agent");
  // Keep a draft, a user-opened field and recovery messages visible across rotation.
  const expanded =
    open ??
    (standard &&
      !accepted &&
      !loop?.instructionsSent &&
      (!compact || !!text || !!error || fallback || unavailable || missing));
  const panel =
    expanded && loop?.running && enabled && !session?.preempted && loop.state !== "paused" ? (
      <form
        className="comp-live-task"
        data-testid="computer-live-task"
        onSubmit={(e) => {
          e.preventDefault();
          if (!pending.current && ready) void submit(text);
        }}
      >
        <div className="comp-live-task-head">
          <span className="ell" title={scope}>
            {scope}
          </span>
          {standard ? (
            <button
              type="button"
              className="pill"
              disabled={busy}
              onClick={(e) => {
                if (bound && !unavailable && !missing) api.openTab(agentKey(bound), { dest: "workbench" });
                else selectAgent(e.currentTarget);
              }}
              title={agent?.title ?? model ?? undefined}
            >
              <span className="ell">
                {unavailable || missing
                  ? t("computer.liveTask.pick")
                  : model || agent?.title || t("computer.liveTask.pick")}
              </span>
              <Icon name={bound && !unavailable && !missing ? "arrowDiag" : "down"} cls="xs" />
            </button>
          ) : (
            <span className="ell">{model}</span>
          )}
        </div>
        <div className="comp-live-task-field">
          <input
            ref={field}
            onFocus={() => setOpen(true)}
            value={text}
            maxLength={4000}
            disabled={!active || busy}
            placeholder={t("computer.liveTask.placeholder")}
            aria-label={t("computer.liveTask.placeholder")}
            onChange={(e) => setText(e.currentTarget.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Escape") {
                e.preventDefault();
                setOpen(false);
              }
            }}
          />
          <button
            className="comp-live-icon-btn"
            type="submit"
            disabled={!text.trim() || !ready || busy}
            aria-label={t("common.send")}
          >
            {busy ? <span className="spin" /> : <Icon name="up" cls="sm" />}
          </button>
        </div>
        <div className="comp-live-task-info" role="status">
          {fallback ? `${t("computer.liveTask.fallback")} ` : ""}
          {explanation}
        </div>
        {loop.framesCaptured !== undefined && (loop.framesCaptured > 0 || loop.captureFailures || loop.sendFailures) ? (
          <Disclosure
            className="comp-live-metrics"
            summary={t("computer.liveTask.counts", { sent: loop.framesSent, captured: loop.framesCaptured })}
          >
            <div className="comp-live-task-info">
              {t("computer.liveStats.deliveries", {
                responses: loop.responsesReceived ?? 0,
                failures: (loop.captureFailures ?? 0) + (loop.sendFailures ?? 0) + (loop.toolFailures ?? 0),
                dropped: loop.framesDropped ?? 0,
              })}
            </div>
            {!standard ? (
              <div className="comp-live-task-info">
                {t("computer.liveStats.audio", { sent: loop.audioChunksSent, received: loop.audioChunksReturned ?? 0 })}
              </div>
            ) : null}
            <dl className="comp-live-timing-list">
              {(["capture", "feedback", "tool", "changedFrame", "interrupt"] as const).map((stage) => {
                const timing = loop.timings?.[stage];
                return (
                  <div key={stage}>
                    <dt>{t(`computer.liveStats.${stage}`)}</dt>
                    <dd className="num">
                      {timing ? `P50 ${timing.p50Ms} · P95 ${timing.p95Ms} ms (n=${timing.samples})` : "—"}
                    </dd>
                  </div>
                );
              })}
            </dl>
          </Disclosure>
        ) : null}
        {error ? (
          <div role="alert" className="comp-live-task-error">
            {error}
          </div>
        ) : null}
      </form>
    ) : null;
  const handoff =
    accepted?.turnId &&
    agent?.state === "running" &&
    agent.id === accepted.agentId &&
    standard &&
    session?.liveSubMode === "act" &&
    !session?.preempted
      ? { agentId: agent.id, turnId: accepted.turnId }
      : null;
  const feedback =
    agent?.state === "failed" || loop?.sendFailures
      ? t("computer.liveTask.deliveryFailed")
      : (loop?.instructionsSent ?? 0) > 0
        ? t("computer.liveTask.sent")
        : t("computer.liveTask.submitted");
  return {
    ready,
    standard,
    expanded,
    toggle,
    panel,
    submit,
    agentId: bound,
    model,
    handoff,
    reply: reply || (accepted ? feedback : null),
  };
}
