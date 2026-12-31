import { readComposerMemory } from "../model/host-composer-memory.ts";
import "./live-model.css";
import { type CacheScope, type ComputerClient, cacheScopeKey, HostRequestError, newCommandId } from "@ramulus/client";
import {
  type CommandInput,
  type CommandOf,
  type ComputerLiveRunnerStatus,
  type ComputerSession,
  type ExecutorInfo,
  supportsLiveObservations,
  unscopeIdentifier,
} from "@ramulus/core";
import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { useComputerDestStore } from "../destinations/computer/store.ts";
import { formatUserError } from "../errors.ts";
import { runCommand, useConversation, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useHostPermissionPrefs } from "../model/host-permission-settings.ts";
import type { ComputerLiveCapsuleSubmission } from "../platform.ts";
import { useShell } from "../shell/context.ts";
import { resolvePreferredModelConfig } from "../state/composer-memory.ts";
import { resolvePermission } from "../state/permissions.ts";
import { openAgentPicker } from "../workbench/AgentPicker.tsx";
import { agentKey, computerKey } from "../workbench/keys.ts";
import { ModelChip, type ModelChipProps } from "../workbench/ModelPicker.tsx";
import { useObserveAgent } from "../workbench/use-observed-agents.ts";
import { openComputerWizard } from "./ComputerWizard.tsx";
import { decideLiveSpeech, LIVE_INPUT_LIMIT, sameLiveSpeech } from "./live-speech.ts";
import { defaultLiveDraft, hasLiveProvider, liveModelSelected, warmLiveAgent } from "./live-warm.ts";

type Delivery = ComputerLiveCapsuleSubmission["status"];
type Draft = { text: string; source: "field" | "voice" | "capsule" };
// Keep each provisional command tied to its own receipt and utterance.
// A matching final can wait behind that command using the very same draft.
type VoiceRevision = { draft: Draft; transcript: string; accepted: boolean };
type Utterance = {
  heard: string;
  catchingUp?: boolean;
  candidate?: {
    text: string;
    mode: ComputerSession["liveSubMode"];
    targetId: string | undefined;
    queued: boolean;
  };
  timer?: ReturnType<typeof setTimeout> | undefined;
  revision?: VoiceRevision;
  firstPreview?: string;
  frozen?: Promise<boolean>;
  interruptFailed?: boolean;
};

function cancelCandidate(speech: Utterance) {
  clearTimeout(speech.timer);
  speech.timer = undefined;
  delete speech.candidate;
}

type Instruction = {
  preview?: VoiceRevision;
  superseded?: boolean;
  draft: Draft;
  previousInput?: { turnId: string; order: number };
  steering: boolean;
  sentBefore: number;
  submissionId?: string;
  commandId: string;
  command?: CommandOf<"agent.create" | "agent.send">;
  scope?: CacheScope;
};

type TaskContext = {
  session: ComputerSession | null | undefined;
  hostName?: string | null | undefined;
  computer: ComputerClient;
  loop: ComputerLiveRunnerStatus | null;
  enabled: boolean;
  followCapsule: boolean;
  allowDirect: boolean;
  onInstruction?(): void;
  onStatus(status: ComputerLiveRunnerStatus): void;
};

/** Draft and receipt recovery stay in memory and belong to one Live run.
 * Never feed a dictated instruction to the remote keyboard. */
export function useLiveTask({
  session,
  hostName,
  computer,
  loop,
  enabled,
  followCapsule,
  allowDirect,
  onInstruction,
  onStatus,
}: TaskContext) {
  const api = useShell();
  const t = useT();
  const id = session?.id;
  const workspaceId = session?.workspaceId;
  const run = loop?.sessionId === id && loop?.running ? loop.liveRunId : undefined;
  const running = Boolean(
    run &&
      session?.mode === "live" &&
      !session.preempted &&
      loop?.state !== "paused" &&
      loop?.state !== "error" &&
      loop?.state !== "connecting",
  );
  const active = running && enabled;
  const capsuleActive = running && followCapsule;
  const available = enabled || followCapsule;
  const setup = session?.mode === "live" && !loop?.running;
  const standard = setup || loop?.effectiveProvider === "standard_agent";
  const follow = loop?.standardFollow === true;
  const sharingNotice = t(follow ? "computer.liveTask.follow" : "computer.liveTask.saved");
  const draft = useComputerDestStore((s) => (id ? s.liveDrafts[id] : undefined));
  const template = draft && draft.workspaceId === workspaceId ? draft : null;
  const [picked, setPicked] = useState<string | null>(null);
  const manualSelection = useRef(false);
  useLayoutEffect(() => {
    if (id) {
      setPicked(null);
      manualSelection.current = false;
    }
  }, [id]);
  const [accepted, setAccepted] = useState<{
    agentId: string;
    turnId?: string;
    itemId?: string;
    previousInput?: Instruction["previousInput"];
    steering: boolean;
    sentBefore: number;
  } | null>(null);
  // Each edit gets a new identity, even if its text matches the previous request.
  // Consecutive microphone finals can arrive before React renders a new field.
  const inbox = useRef<Draft[]>([]);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  function replaceDrafts(next: Draft[]) {
    inbox.current = next;
    setDrafts(next);
  }
  const text = drafts[0]?.text ?? "";
  // Preserve the phrase that crosses the Host limit. Stop collecting further
  // speech until the operator has reviewed the drafts instead of dropping any.
  const voiceBacklogFull =
    drafts.reduce((size, item) => (item.source === "voice" ? size + item.text.length + 1 : size), -1) >
    LIVE_INPUT_LIMIT;
  const submissions = useRef(new Set<string>());
  const pickButton = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState("");
  const permissionPrefs = useHostPermissionPrefs(workspaceId);
  const [configuring, setConfiguring] = useState(false);
  const changes = useRef(Promise.resolve());
  const [busy, setBusy] = useState(false);
  const current = useRef({ run, id });
  const pending = useRef<Instruction | null>(null);
  // Only consecutive finals from one uninterrupted mic session can follow
  // an acknowledged voice command. Typed edits and receipt recovery stay manual.
  const voiceChain = useRef<"starting" | "sending" | "accepted" | null>(null);
  const onsets = useRef(new Set<Promise<unknown>>());
  const [interrupting, setInterrupting] = useState(false);
  const speaking = useRef(false);
  const utterance = useRef<Utterance>({ heard: "" });
  const resetSpeech = useCallback(() => {
    cancelCandidate(utterance.current);
    utterance.current = { heard: "" };
  }, []);
  // A create receipt and the Agent projection travel independently. Keep
  // listening during that gap, but do not submit to an unverified recipient.
  const [voiceCreate, setVoiceCreate] = useState<{ workspaceId: string; agentId?: string } | null>(null);
  const retry = useRef<Instruction | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const feedbackId = useId();
  const agents = useHostTree((s) => (standard ? s.agents : null));
  const executorCatalog = useHostTree((s) =>
    standard && workspaceId ? (api.host.executorsForWorkspace?.(workspaceId) ?? s.executors) : null,
  );
  const bound = session?.agentId ?? accepted?.agentId;
  const selected = standard ? (bound ?? picked) : null;
  const agent = agents?.find(
    (a) => a.id === selected && a.workspaceId === workspaceId && !a.archived && !a.nativeSubagent,
  );
  const executor = agent?.executor ?? (!selected ? template?.executor : undefined);
  const executorInfo =
    standard && workspaceId && executor ? executorCatalog?.find((item) => item.id === executor) : undefined;
  const unavailable = Boolean(
    executor && (!executorInfo || !supportsLiveObservations(executor, executorInfo.capabilities)),
  );
  const missing = !!selected && !agent;
  const model = standard
    ? [agent ? (agent.model ?? agent.executor) : (template?.model ?? executor), agent ? agent.effort : template?.effort]
        .filter(Boolean)
        .join(" · ")
    : loop?.model;
  const recipientReady = Boolean(
    (agent || (!selected && template)) && liveModelSelected(executorInfo, agent ? agent.model : template?.model),
  );

  // A new Live session should be usable immediately. The old path waited for
  // the operator to open the picker before it created the agent.create draft,
  // which left Start Live disabled and made a temporarily stuck picker fatal.
  // Seed the same default executor/model/permission that New Agent uses. This
  // remains a draft until the first Live instruction, so opening Live never
  // creates an empty Agent or overwrites a deliberate selection.
  useEffect(() => {
    if (manualSelection.current || !standard || !available || !id || !workspaceId || bound || picked || template)
      return;
    if (useComputerDestStore.getState().liveDrafts[id]) return;
    const liveDraft = defaultLiveDraft({
      workspaceId,
      executors: executorCatalog ?? [],
      prefs: readComposerMemory(api, workspaceId),
      permissionPrefs,
    });
    if (!liveDraft) return;
    useComputerDestStore.getState().setLiveDraft(id, liveDraft);
  }, [api, bound, available, executorCatalog, id, permissionPrefs, picked, standard, template, workspaceId]);

  const [directFor, setDirectFor] = useState<string | null>(null);
  useEffect(() => {
    if (!setup || !enabled || !id || recipientReady || !allowDirect) return;
    const ac = new AbortController();
    void hasLiveProvider(computer, ac.signal).then((ok) => {
      if (!ac.signal.aborted) setDirectFor(ok ? id : null);
    });
    return () => ac.abort();
  }, [setup, enabled, id, recipientReady, allowDirect, computer]);
  const canStart = !configuring && (recipientReady || (allowDirect && directFor === id));
  const configured = !configuring && (standard ? recipientReady : !!computer.sendLiveInstruction);
  const ready = active && configured;
  const capsuleReady = capsuleActive && configured;

  // Initial setup can precede the Agent projection or the executor catalog.
  // Retry eligibility on those transitions, not on every level or status tick.
  const warmed = useRef<string | null>(null);
  useEffect(() => {
    if (!available || !run || !bound || !standard) {
      warmed.current = null;
      return;
    }
    const key = JSON.stringify([id, run, bound]);
    if (warmed.current !== key && agent && executorInfo && warmLiveAgent(api.host, session, loop, bound))
      warmed.current = key;
  }, [api.host, available, run, id, bound, standard, agent, executorInfo, session, loop]);
  const awaitingVoiceAgent = Boolean(
    active &&
      standard &&
      !configuring &&
      voiceCreate &&
      voiceCreate.workspaceId === workspaceId &&
      selected &&
      (!voiceCreate.agentId || selected === voiceCreate.agentId) &&
      !agents?.some((a) => a.id === selected),
  );
  useEffect(() => {
    if (!voiceCreate) return;
    if (!active || !standard || agent || (!awaitingVoiceAgent && !pending.current)) {
      setVoiceCreate(null);
      return;
    }
    // A missing projection must not keep a microphone alive indefinitely.
    const timer = setTimeout(() => setVoiceCreate(null), 10_000);
    return () => clearTimeout(timer);
  }, [voiceCreate, active, standard, agent, awaitingVoiceAgent]);
  // The viewer may be the only open pane for this Agent. Subscribe before
  // sending so the Host forwards the deltas between durable message events.
  // The visible desktop capsule can accept its own text and follow a reply.
  // Field, microphone and remote input still require the visible viewer.
  const observe = standard && running && available;
  useObserveAgent(api.host, observe ? (agent?.id ?? accepted?.agentId) : null, followCapsule);
  const conversation = useConversation(observe ? accepted?.agentId : null, false, followCapsule);
  const turn = accepted?.turnId ? conversation?.turns.find((item) => item.id === accepted.turnId) : undefined;
  // Host order is stable across clock skew and updates to an existing message.
  // A steer shares its turn with the previous response. Only stream when
  // receipt, latest user item and native message agree on the correction.
  const input = turn && conversation?.items.findLast((item) => item.kind === "user_message" && item.turnId === turn.id);
  function latestReply() {
    if (!conversation || !accepted || input?.kind !== "user_message" || !input.computerLiveInput) return null;
    // The previous turn can finish while the operator is speaking. A receipt
    // identifying this new initial input wins over a stale running projection.
    if (accepted.steering && input.order === 0 && !accepted.itemId) return null;
    const previous = accepted.previousInput;
    if (previous?.turnId === input.turnId && input.order <= previous.order) return null;
    if (accepted.itemId && accepted.itemId !== input.id) return null;
    // A late, unlinked completion must not replace a verified streaming answer.
    // Legacy senders only supply a fallback once the turn has settled.
    let fallback: string | undefined;
    for (let index = conversation.items.length - 1; index >= 0; index--) {
      const item = conversation.items[index];
      if (item?.id === input.id) break;
      if (
        item?.kind !== "agent_message" ||
        item.subagentId ||
        item.turnId !== input.turnId ||
        item.order <= input.order
      )
        continue;
      if (item.computerLiveInputId && item.computerLiveInputId !== input.id) continue;
      if (input.order === 0 || (accepted.itemId && item.computerLiveInputId === input.id)) return item.text;
      if (turn?.status === "completed" && !item.streaming) fallback ??= item.text;
    }
    return fallback;
  }
  const reply = latestReply()?.trim().slice(-2000) || null;
  useLayoutEffect(() => {
    current.current = { run, id };
    setInterrupting(false);
    speaking.current = false;
    setVoiceCreate(null);
    voiceChain.current = null;
    pending.current = null;
    retry.current = null;
    resetSpeech();
    setAccepted(null);
    inbox.current = [];
    setDrafts([]);
    submissions.current.clear();
    setError("");
    setBusy(false);
    setConfiguring(false);
    return () => {
      current.current = { run: undefined, id: undefined };
      resetSpeech();
      onsets.current.clear();
      pending.current = null;
    };
  }, [run, id, resetSpeech]);

  function resolveCapsule(submissionId: string | undefined, status: Delivery) {
    if (!id || !run || !submissionId || current.current.id !== id || current.current.run !== run) return;
    void api.platform.computerLive
      ?.resolveCapsuleSubmission?.({ sessionId: id, liveRunId: run, submissionId, status })
      .catch(() => {});
  }

  function advance(status: Exclude<Delivery, "unknown">) {
    // Resolving an unknown outcome in the Workbench must release that exact
    // capsule submission, even when the next draft contains identical text.
    if (status === "discarded") voiceChain.current = null;
    resolveCapsule(retry.current?.submissionId, status);
    const tail = inbox.current.slice(1);
    replaceDrafts(tail);
    setError("");
    retry.current = null;
  }

  const deliver = async (
    raw: string,
    source: Draft["source"],
    submissionId?: string,
    nextVoice?: Draft,
    preview?: VoiceRevision,
  ): Promise<Delivery> => {
    const instruction = raw.trim();
    if (
      !instruction ||
      !run ||
      !id ||
      current.current.run !== run ||
      current.current.id !== id ||
      !(source === "capsule" ? capsuleActive : active)
    )
      return "rejected";
    const original = retry.current;
    // Usually the onset was acknowledged long before transcription. On a
    // slow link the final must not overtake that stop and get blocked by it.
    const waitingOnSpeech = source === "voice" && onsets.current.size > 0;
    if (waitingOnSpeech && ready && !original && !error && !pending.current && !inbox.current.length) {
      voiceChain.current = "starting";
    }
    if (
      waitingOnSpeech ||
      (!configured && !(original?.command && api.host.recoverReceipt)) ||
      pending.current ||
      (source === "voice" && (original || error || (inbox.current.length && !nextVoice)))
    ) {
      if (source === "voice" && !preview) {
        replaceDrafts([...inbox.current.filter((item) => item.text.trim()), { text: instruction, source }]);
      }
      return "rejected";
    }
    if (
      original &&
      (original.draft.text.trim() !== instruction || (source === "capsule" && original.draft.source !== "capsule"))
    )
      return "rejected";
    const draft =
      nextVoice ?? original?.draft ?? (source === "field" ? inbox.current[0] : { text: instruction, source });
    if (!draft) return "rejected";
    const commandId = original?.commandId ?? newCommandId();
    if (!original) onInstruction?.();
    const attempt: Instruction = original ?? {
      draft,
      ...(preview ? { preview } : {}),
      commandId,
      ...(input ? { previousInput: { turnId: input.turnId, order: input.order } } : {}),
      ...(submissionId ? { submissionId } : {}),
      steering: agent?.state === "running" || agent?.state === "waiting",
      sentBefore: loop?.instructionsSent ?? 0,
    };
    pending.current = attempt;
    if (!original) delete utterance.current.frozen;
    if (source !== "voice") cancelCandidate(utterance.current);
    voiceChain.current = standard && source === "voice" && !original ? "sending" : null;
    setBusy(true);
    setError("");
    const valid = () => current.current.run === run && current.current.id === id && pending.current === attempt;
    const retain = (status: "unknown" | "rejected", reason: string, code?: string): Delivery => {
      if (!valid()) return "unknown";
      if (status === "rejected" && attempt.superseded) {
        // Never put a cancelled preview or coalesced command back in front
        // of its correction. A denial or a manual recovery breaks the chain.
        const cancelled = code === "cancelled" || code === "live_input_cancelled";
        voiceChain.current = cancelled && voiceChain.current === "sending" ? "starting" : null;
        if (original) advance("rejected");
        else if (inbox.current.includes(draft)) replaceDrafts(inbox.current.filter((item) => item !== draft));
        if (!cancelled) setError(reason);
        setVoiceCreate(null);
        return status;
      }
      voiceChain.current = null;
      setVoiceCreate(null);
      if (status === "rejected" && original?.submissionId) {
        // The capsule restores its rejected draft. Keep a later Workbench
        // edit in place rather than offering two copies for submission.
        advance("rejected");
        return status;
      }
      retry.current = status === "unknown" ? attempt : null;
      // A definite capsule rejection restores the input in its own window.
      // Unknown delivery also exposes a way to check the original in Workbench.
      if (status === "unknown" || source !== "capsule") {
        if (inbox.current[0] !== draft) replaceDrafts([draft, ...inbox.current.filter((item) => item !== draft)]);
      }
      setError(reason);
      return status;
    };
    const unknown = () => retain("unknown", t("computer.liveTask.unknown"));
    try {
      if (standard) {
        const context = {
          computerSessionId: id,
          computerLiveRunId: run,
          ...(follow ? { computerLiveFollow: true } : {}),
          ...(source === "voice" && loop?.standardPreview === true
            ? { computerLiveSpeechPhase: preview ? ("preview" as const) : ("final" as const) }
            : {}),
          text: instruction,
          mentions: [],
        };
        const command: CommandOf<"agent.send" | "agent.create"> | undefined =
          original?.command ??
          (agent
            ? { ...context, type: "agent.send", commandId, agentId: agent.id, mode: "steer" }
            : template
              ? { ...template, ...context, type: "agent.create", commandId, guidanceScenario: "computer_live" }
              : undefined);
        if (!command || (original && !original.command)) return unknown();
        attempt.command = command;
        const currentScope = () =>
          api.host.scopeForResource?.(command.type === "agent.send" ? command.agentId : command.workspaceId);
        const before = currentScope();
        if (!original && before) attempt.scope = before;
        const originalKey = attempt.scope && cacheScopeKey(attempt.scope);
        const sameScope = () => {
          const scope = currentScope();
          return (scope ? cacheScopeKey(scope) : undefined) === originalKey;
        };
        if (!sameScope()) return unknown();
        if (command.type === "agent.create" && voiceChain.current === "sending") {
          setVoiceCreate({ workspaceId: command.workspaceId });
        }
        // Look up the exact original. A later draft can supersede that intent,
        // so a missing receipt is never permission to retransmit it.
        let receipt = original ? await api.host.recoverReceipt?.(command, undefined, original.scope) : null;
        if (!valid()) return "unknown";
        if (!sameScope()) return unknown();
        if (!receipt) {
          if (
            original &&
            (original.preview ||
              inbox.current.length > 1 ||
              api.host.recoverReceipt ||
              original.draft.source === "capsule")
          )
            return unknown();
          const { type, commandId: cid, ...input } = command;
          receipt = await api.host.command(type, input, cid);
          if (!valid()) return "unknown";
          if (!sameScope()) return unknown();
        }
        if (!receipt || receipt.commandId !== commandId || receipt.error?.code === "outcome_unknown") return unknown();
        if (receipt.status !== "accepted")
          return retain(
            "rejected",
            formatUserError(receipt.error ?? t("host.operation.failed"), t),
            receipt.error?.code,
          );
        const agentId = receipt.result?.agentId ?? (command.type === "agent.send" ? command.agentId : undefined);
        if (command.type === "agent.create") {
          setVoiceCreate(
            agentId && receipt.result?.turnId && voiceChain.current === "sending"
              ? { workspaceId: command.workspaceId, agentId }
              : null,
          );
        }
        if (agentId) {
          const turnId = receipt.result?.turnId;
          if (voiceChain.current === "sending") voiceChain.current = turnId ? "accepted" : null;
          setAccepted((previous) => ({
            agentId,
            previousInput: attempt.previousInput,
            ...(receipt.result?.itemId ? { itemId: receipt.result.itemId } : {}),
            steering: attempt.steering || (!!turnId && previous?.turnId === turnId),
            sentBefore: attempt.sentBefore,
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
        if (!computer.sendLiveInstruction || original?.command || (original && inbox.current.length > 1))
          return unknown();
        const next = await computer.sendLiveInstruction(id, { liveRunId: run, commandId, text: instruction });
        if (!valid() || next.liveRunId !== run || next.sessionId !== id) return unknown();
        onStatus(next);
      }
      if (attempt.preview) attempt.preview.accepted = true;
      if (inbox.current[0] === draft) advance("accepted");
      else if (preview && inbox.current.includes(draft)) replaceDrafts(inbox.current.filter((item) => item !== draft));
      return "accepted";
    } catch (err) {
      if (
        !original &&
        err instanceof HostRequestError &&
        err.code !== "outcome_unknown" &&
        [400, 401, 403, 404, 409, 413, 422, 429].includes(err.status)
      )
        return retain("rejected", formatUserError(err, t), err.code);
      return unknown();
    } finally {
      if (valid()) {
        pending.current = null;
        setBusy(false);
      }
    }
  };

  function speechActive() {
    return standard && active && !!run && !!id && current.current.run === run && current.current.id === id;
  }

  // This notification has its own channel. Do not queue it behind the
  // previous screenshot, receipt, recognizer endpoint or a debounce.
  function freezeSpeech() {
    const speech = utterance.current;
    if (!run || !id || speech.frozen) return;
    const pendingCommandId = pending.current?.commandId ?? retry.current?.commandId;
    const onset = computer.triggerBargeIn?.(id, "vad_speech_onset", undefined, {
      liveRunId: run,
      ...(pendingCommandId ? { pendingCommandId } : {}),
    });
    if (!onset) return;
    onsets.current.add(onset);
    setInterrupting(true);
    speech.frozen = onset
      .then((result) => result.ok && result.sessionId === id && !result.paused)
      .catch(() => false)
      .then((ok) => {
        speech.interruptFailed = !ok;
        return ok;
      })
      .finally(() => {
        if (onsets.current.delete(onset) && !onsets.current.size) setInterrupting(false);
      });
  }

  function beginSpeech() {
    if (!speechActive()) return;
    if (utterance.current.revision && pending.current?.preview === utterance.current.revision)
      pending.current.superseded = true;
    resetSpeech();
    speaking.current = true;
    freezeSpeech();
  }

  function recognize(raw: string, phase: "preview" | "final") {
    const speech = utterance.current;
    const revision = speech.revision;
    const decision = decideLiveSpeech({
      text: raw,
      phase,
      mode: session?.liveSubMode,
      previous: revision?.draft.text,
      previousTranscript: revision?.transcript,
      firstPreview: loop?.standardPreview ? speech.firstPreview : undefined,
      accepted: revision?.accepted ? revision.draft.text : undefined,
    });
    if (decision.interrupt) {
      delete speech.revision;
      const issued = pending.current ?? retry.current;
      if (issued?.draft.source === "voice") issued.superseded = true;
      freezeSpeech();
      // A stop cancels the voice backlog. In Act, never concatenate
      // superseded actions with a correction. Keep manual/recovery drafts.
      const supersedes = decision.action === "stop" || revision || decision.text !== raw.trim();
      if (voiceChain.current && !retry.current && (supersedes || session?.liveSubMode !== "guide")) {
        const remaining = inbox.current.filter((item) => item.source !== "voice" || item === pending.current?.draft);
        if (remaining.length !== inbox.current.length) replaceDrafts(remaining);
      }
    }
    return decision;
  }

  function flushPreview() {
    const speech = utterance.current;
    const { candidate } = speech;
    if (!candidate || speech.timer || pending.current || onsets.current.size || awaitingVoiceAgent) return;
    if (
      !speechActive() ||
      !ready ||
      candidate.mode !== session?.liveSubMode ||
      candidate.targetId !== session?.targetId ||
      (candidate.queued && !voiceChain.current) ||
      !computer.triggerBargeIn ||
      speech.interruptFailed ||
      retry.current ||
      error ||
      inbox.current.length ||
      (voiceChain.current === "accepted" && (agent?.id !== accepted?.agentId || !accepted?.turnId))
    ) {
      cancelCandidate(speech);
      return;
    }
    const draft: Draft = { text: candidate.text, source: "voice" };
    delete speech.candidate;
    speech.revision = { draft, transcript: speech.heard, accepted: false };
    if (loop?.standardPreview && candidate.mode === "act") speech.firstPreview ??= draft.text;
    void deliver(draft.text, "voice", undefined, draft, speech.revision);
  }

  // A timer runs against the current run, recipient, permissions and draft.
  // Receipts and onset acknowledgements wake a blocked preview without polling.
  const flushAfterDelay = useEffectEvent(flushPreview);
  function previewVoice(raw: string, catchingUp = false) {
    if (!speechActive()) return;
    const phrase = raw.trim();
    // An empty interim can precede a final. Preserve its receipt until a
    // final or a fresh phrase actually arrives (including VAD-less clients).
    if (phrase && !utterance.current.heard && utterance.current.revision) beginSpeech();
    const speech = utterance.current;
    if (phrase === speech.heard && catchingUp === !!speech.catchingUp) return;
    speech.heard = phrase;
    speech.catchingUp = catchingUp;
    if (!phrase) return cancelCandidate(speech);
    speaking.current = true;
    // Keep interruption immediate. A delayed transcript may revoke work,
    // but it cannot start or queue an action until the current audio agrees.
    const decision = recognize(phrase, "preview");
    if (
      catchingUp ||
      decision.action !== "submit" ||
      retry.current ||
      error ||
      voiceBacklogFull ||
      (pending.current && !voiceChain.current) ||
      (inbox.current.length && !voiceChain.current)
    )
      return cancelCandidate(speech);
    // Harmless recognizer updates must not keep pushing back the deadline.
    if (speech.candidate && !decision.interrupt && sameLiveSpeech(speech.candidate.text, decision.text)) return;
    cancelCandidate(speech);
    speech.candidate = {
      text: decision.text,
      mode: session?.liveSubMode,
      targetId: session?.targetId,
      queued: !!pending.current,
    };
    if (!decision.delayMs) return flushPreview();
    speech.timer = setTimeout(() => {
      speech.timer = undefined;
      if (speech === utterance.current) flushAfterDelay();
    }, decision.delayMs);
  }

  async function submit(raw: string, source: Draft["source"], submissionId?: string): Promise<Delivery> {
    if (source !== "voice") return deliver(raw, source, submissionId);
    if (!speechActive()) return "rejected";
    speaking.current = false;
    const decision = recognize(raw, "final");
    const { revision, frozen } = utterance.current;
    resetSpeech();
    if (decision.action === "stop") {
      const confirmed = await frozen;
      if (!confirmed && speechActive() && !retry.current) setError(t("computer.liveTask.deliveryFailed"));
      return confirmed ? "accepted" : "unknown";
    }
    if (decision.action === "duplicate") return "accepted";
    if (decision.action === "wait") {
      if (decision.text) replaceDrafts([...inbox.current, { text: decision.text, source }]);
      return "rejected";
    }
    if (revision) {
      // The final beat the receipt. Retain it for review on rejection or
      // recovery, but remove only this exact draft on confirmed acceptance.
      if (!inbox.current.includes(revision.draft)) replaceDrafts([...inbox.current, revision.draft]);
      return "unknown";
    }
    return deliver(decision.text, source);
  }

  function continueVoice(listening: boolean, finalizing = false) {
    if (!listening || !active || !standard || retry.current || error) {
      // A mic flush can still yield the final for the last accepted preview.
      if (!active || !standard || (!listening && !finalizing)) resetSpeech();
      else cancelCandidate(utterance.current);
      voiceChain.current = null;
      speaking.current = false;
      if (voiceCreate) setVoiceCreate(null);
      return;
    }
    flushPreview();
    const queued = inbox.current;
    if (
      pending.current ||
      busy ||
      !queued.length ||
      (voiceChain.current !== "starting" && voiceChain.current !== "accepted") ||
      interrupting ||
      onsets.current.size ||
      awaitingVoiceAgent ||
      speaking.current
    )
      return;
    if (
      !ready ||
      (voiceChain.current === "accepted" && (agent?.id !== accepted?.agentId || !accepted?.turnId)) ||
      queued.some((item) => item.source !== "voice")
    ) {
      voiceChain.current = null;
      return;
    }
    // Deliver the entire backlog as one correction with one fresh frame.
    // Never replay intermediate targets, split a correction, or truncate it.
    const text = queued.map((item) => item.text).join("\n");
    if (text.length > LIVE_INPUT_LIMIT) {
      voiceChain.current = null;
      return;
    }
    const next: Draft = { text, source: "voice" };
    replaceDrafts([next]);
    void deliver(text, "voice", undefined, next);
  }

  function submitCapsule(raw: string, submissionId?: string) {
    if (submissionId) {
      if (submissions.current.has(submissionId)) return;
      submissions.current.add(submissionId);
    }
    void deliver(raw, "capsule", submissionId).then((status) => resolveCapsule(submissionId, status));
  }

  function openTask() {
    requestAnimationFrame(() => {
      if (current.current.run !== run || current.current.id !== id) return;
      if (standard && !ready && pickButton.current && !pickButton.current.disabled) pickButton.current.focus();
      else field.current?.focus();
    });
  }

  function currentRun() {
    return (
      (setup || !!run) && current.current.run === run && current.current.id === id && !pending.current && !retry.current
    );
  }

  function selectAgent(anchor: HTMLElement) {
    if (!workspaceId || !id || !currentRun()) return;
    const available = (executorCatalog ?? api.host.getState().executors).filter((e) =>
      supportsLiveObservations(e.id, e.capabilities),
    );
    const choices = (agents ?? []).filter(
      (a) =>
        a.workspaceId === workspaceId && !a.archived && !a.nativeSubagent && available.some((e) => e.id === a.executor),
    );
    function select(selection: { agentId: string } | { liveDraft: CommandInput<"agent.create"> }) {
      if (!currentRun() || !id || !workspaceId) return;
      manualSelection.current = true;
      voiceChain.current = null;
      cancelCandidate(utterance.current);
      if (bound) {
        // Rebinding a shared task requires fresh consent. Cancellation leaves the original intact.
        openComputerWizard(api, {
          liveSubMode: "act",
          workspaceId,
          ...selection,
          hostKey: api.host.directory?.sourceForWorkspace(workspaceId)?.key ?? null,
          isLiveEntryCurrent: currentRun,
          onOpened: (next) => {
            if (currentRun())
              void computer
                .stopLiveLoop?.(id)
                .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
            api.openTab(computerKey(next.id), { dest: "workbench" });
          },
        });
        return;
      }
      if ("liveDraft" in selection) useComputerDestStore.getState().setLiveDraft(id, selection.liveDraft);
      setPicked("agentId" in selection ? selection.agentId : null);
      setError("");
    }
    const create = (exec: ExecutorInfo) => {
      const prefs = readComposerMemory(api, workspaceId);
      const { model, effort, fast } = resolvePreferredModelConfig({ prefs, exec, workspaceId });
      const permissionMode = resolvePermission({
        prefs: permissionPrefs,
        surface: "workbench",
        workspaceId: unscopeIdentifier(workspaceId),
        executor: exec,
      }).effective;
      select({
        liveDraft: {
          workspaceId,
          executor: exec.id,
          model: exec.capabilities.modelCatalog ? null : model,
          effort,
          fast,
          permissionMode,
          text: "",
          mentions: [],
          parentId: null,
          guidanceScenario: "computer_live",
        },
      });
    };
    const chooseExecutor = () =>
      openAgentPicker(
        api.overlays,
        anchor,
        {
          // The prefiltered catalog belongs to this workspace. A live inventory
          // subscription would replace it with text-only executors as well.
          executors: available,
          execId: !selected ? (template?.executor ?? null) : null,
          allowReselect: true,
          onPick: create,
        },
        { align: "start" },
      );
    if (!choices.length && available.length && !bound) return chooseExecutor();
    api.overlays.menu(
      anchor,
      [
        {
          label: t("computer.copilot.newAgent"),
          icon: "edit",
          run: () => {
            chooseExecutor();
          },
        },
        ...choices.map((a) => ({ label: a.title, checked: selected === a.id, run: () => select({ agentId: a.id }) })),
      ],
      { align: "start" },
    );
  }

  const pickModel: ModelChipProps["onPick"] = (change) => {
    if (!id || !currentRun() || !executorInfo) return;
    voiceChain.current = null;
    cancelCandidate(utterance.current);
    if (!agent && template && !selected) {
      const store = useComputerDestStore.getState();
      const latest = store.liveDrafts[id];
      if (latest?.workspaceId === workspaceId && latest?.executor === executorInfo.id)
        store.setLiveDraft(id, { ...latest, ...change });
      return;
    }
    if (!agent || agent.state !== "idle") return;
    const requested = agent.id;
    setConfiguring(true);
    const applying = changes.current.then(async () => {
      if (!currentRun()) return;
      const latest = api.host
        .getState()
        .agents.find((a) => a.id === requested && a.workspaceId === workspaceId && !a.archived && !a.nativeSubagent);
      if (!latest || latest.state !== "idle" || latest.executor !== executorInfo.id) return;
      const outcome = await runCommand(api.host, "agent.configure", {
        agentId: requested,
        model: latest.model,
        effort: latest.effort,
        fast: latest.fast,
        ...change,
        permissionMode: latest.permissionMode,
      });
      if (currentRun() && outcome.error) api.overlays.toast(outcome.error, { kind: "err" });
    });
    changes.current = applying;
    void applying.finally(() => {
      if (changes.current === applying && currentRun()) setConfiguring(false);
    });
  };

  const scope = [hostName, session?.target.label].filter(Boolean).join(" · ");
  const problem = !run
    ? t("computer.liveTask.update")
    : standard && unavailable
      ? t("computer.liveTask.unsupported")
      : null;
  const degraded = loop?.degradedReason;
  const fallback =
    degraded === "realtime_connect_failed_using_standard_mode" ||
    degraded === "realtime_direct_disabled_by_policy" ||
    (standard && loop?.requestedProvider !== "auto" && loop?.requestedProvider !== "standard_agent");
  const uncertain = retry.current !== null;
  const checkOnly =
    uncertain &&
    standard &&
    (!!retry.current?.preview ||
      drafts.length > 1 ||
      !!api.host.recoverReceipt ||
      retry.current?.draft.source === "capsule");
  const canSend =
    (ready || (active && checkOnly && !!api.host.recoverReceipt)) &&
    !busy &&
    (!retry.current?.preview || !!api.host.recoverReceipt) &&
    text.trim().length <= LIVE_INPUT_LIMIT &&
    !!text.trim() &&
    !(uncertain && !standard && drafts.length > 1);
  const discardLabel = [t("draft.discardSaved"), text].filter(Boolean).join(" · ");
  const sendLabel = checkOnly ? t("queue.checkReceipt") : uncertain ? t("common.retry") : t("common.send");
  const modelPicker = (
    <div className="comp-live-task-head comp-live-model" title={scope}>
      {standard ? (
        <>
          <button
            type="button"
            ref={pickButton}
            className="pill"
            disabled={busy || uncertain || configuring || !workspaceId}
            onClick={(e) => {
              if (bound && recipientReady) api.openTab(agentKey(bound), { dest: "workbench" });
              else selectAgent(e.currentTarget);
            }}
            title={agent?.title ?? scope}
          >
            <span className="ell">
              {unavailable || missing
                ? t("computer.liveTask.pick")
                : agent?.title || executorInfo?.name || t("computer.liveTask.pick")}
            </span>
            <Icon name={bound && recipientReady ? "arrowDiag" : "down"} cls="xs" />
          </button>
          {executorInfo &&
          !unavailable &&
          workspaceId &&
          executorInfo.capabilities.modelCatalog &&
          (!agent || agent.state === "idle") ? (
            <fieldset className="comp-live-model-picker" disabled={busy || uncertain || configuring}>
              <ModelChip
                key={agent?.id ?? executorInfo.id}
                exec={executorInfo}
                workspaceId={workspaceId}
                initialView="browse"
                compactLabel={recipientReady ? undefined : t("model.selectTitle")}
                align="end"
                modelId={agent ? agent.model : (template?.model ?? null)}
                effort={agent ? agent.effort : (template?.effort ?? null)}
                fast={Boolean(agent ? agent.fast : template?.fast)}
                onPick={pickModel}
              />
            </fieldset>
          ) : recipientReady ? (
            <span className="ell">{model}</span>
          ) : null}
        </>
      ) : (
        <>
          <span className="ell">{scope}</span>
          <span className="ell">{model}</span>
        </>
      )}
    </div>
  );
  const panel =
    loop?.running && enabled && !session?.preempted && loop.state !== "paused" ? (
      <form
        className="comp-live-task"
        data-testid="computer-live-task"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSend) void submit(text, "field");
        }}
      >
        <div className="comp-live-task-field">
          <Icon name="keyboard" cls="comp-live-keyboard" />
          <input
            ref={field}
            onFocus={() => {
              if (ready && !busy && !uncertain) warmLiveAgent(api.host, session, loop, accepted?.agentId);
            }}
            value={text}
            maxLength={LIVE_INPUT_LIMIT}
            disabled={!active}
            readOnly={uncertain}
            placeholder={t("computer.liveTask.placeholder")}
            aria-label={t("computer.liveTask.placeholder")}
            aria-describedby={feedbackId}
            onChange={(e) => {
              if (uncertain) return;
              voiceChain.current = null;
              cancelCandidate(utterance.current);
              const value = e.currentTarget.value;
              replaceDrafts(
                !value && inbox.current.length <= 1
                  ? []
                  : [{ text: value, source: "field" }, ...inbox.current.slice(1)],
              );
              setError("");
            }}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Escape") {
                e.preventDefault();
                e.currentTarget.blur();
              }
            }}
          />
          {drafts.length > 1 || uncertain ? (
            <button
              type="button"
              className="comp-live-icon-btn"
              disabled={busy}
              aria-label={discardLabel}
              data-tip={discardLabel}
              onClick={() => {
                if (pending.current || inbox.current[0] !== drafts[0]) return;
                advance("discarded");
                if (inbox.current.length) field.current?.focus();
              }}
            >
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
          <button
            className="comp-live-icon-btn"
            type="submit"
            disabled={!canSend}
            title={sendLabel}
            aria-label={sendLabel}
          >
            {busy ? (
              <span className="spin" />
            ) : (
              <Icon name={checkOnly ? "search" : uncertain ? "reload" : "up"} cls="sm" />
            )}
          </button>
        </div>
        <div id={feedbackId} className="comp-live-task-feedback">
          {drafts[1] ? (
            <div className="comp-live-task-head" data-testid="live-held-drafts">
              <span className="ell" role="status" title={drafts[1].text}>
                {t("queue.headerHeld", { n: drafts.length - 1 })} · {drafts[1].text}
              </span>
            </div>
          ) : null}
          {error ? (
            <div role="alert" className="comp-live-task-error">
              {error}
            </div>
          ) : null}
          {problem || fallback ? (
            <div className="comp-live-task-info" role="status">
              {problem || t("computer.liveTask.fallback")}
            </div>
          ) : null}
          {standard && !problem && !uncertain && !error && text.trim() ? (
            <div className="comp-live-sharing-note">
              <Icon name="lock" cls="sm" />
              {sharingNotice}
            </div>
          ) : null}
        </div>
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
  // Never attribute a pre-existing running Agent or an earlier send counter to this request.
  const failed = turn?.status === "failed" || turn?.status === "interrupted";
  function progress() {
    if (busy) return t(uncertain ? "recovery.checking" : "live.sending");
    if (uncertain) return t("state.unknown");
    if (error) return t("computer.liveTask.deliveryFailed");
    if (failed) return t(turn?.status === "failed" ? "state.failed" : "state.interrupted");
    if (reply) return null;
    if (turn?.status === "running") return t(agent?.state === "waiting" ? "state.waiting" : "state.running");
    if (turn?.status === "completed") return t("state.done");
    if (turn?.status === "unknown") return t("state.unknown");
    if (accepted)
      return t(
        (loop?.instructionsSent ?? 0) > accepted.sentBefore ? "computer.liveTask.sent" : "computer.liveTask.submitted",
      );
    return null;
  }
  const progressLabel = progress();
  return {
    ready,
    capsuleReady,
    sharingNotice,
    canStart,
    modelPicker,
    canSelectAgent: capsuleActive && standard && !configured && !configuring,
    standard,
    needsRecipient: standard && (!recipientReady || unavailable || missing),
    hasError: Boolean(error),
    hasDraft: Boolean(text.trim()),
    panel,
    submit,
    submitCapsule,
    beginSpeech,
    awaitingVoiceAgent,
    voiceBacklogFull,
    continueVoice,
    previewVoice,
    openTask,
    progressLabel,
    agentId: bound,
    model,
    handoff,
    reply: busy || error || failed ? null : reply,
  };
}
