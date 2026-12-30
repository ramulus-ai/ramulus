/** Private worker. See bench-computer-standard.ts for the public entry point. */
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { createControlledAdapter, fullCaps } from "../apps/host/src/testing/controlled-adapter.ts";
import { createHostClient, HostRequestError } from "../packages/client/src/host-client.ts";
import type { StartOptions, TurnInput } from "../packages/core/src/index.ts";
import { decideLiveSpeech } from "../packages/workbench-ui/src/computer/live-speech.ts";
import { type BenchHost, cleanupMs, deadline, serve, setupMs, until, withHost } from "./bench-computer-live-host.ts";
import { driverTiming, target } from "./bench-computer-live-target.ts";
import { StandardWindow } from "./bench-computer-standard-target.ts";
import {
  type Delivery,
  expected,
  type Scenario,
  type StandardTrial,
  type Update,
} from "./bench-computer-standard-trace.ts";

const clock = {
  previewMs: 20,
  fragmentMs: 150,
  correctionMs: 340,
  correctionTailMs: 220,
  speechMs: 340,
  finalLagMs: 32,
  settleMs: 80,
};
const down = "向下滚动";
const filler = "请向下滚动一下吧。";
const click = "点击左边按钮";

function code(error: unknown) {
  const value = error instanceof HostRequestError ? error.code : error instanceof Error ? error.name : "trial_failed";
  return /^[a-zA-Z0-9_]{1,64}$/.test(value) ? value : "trial_failed";
}

// Retain the normal Host send and steer code, protected image attachment and
// session-bound Agent token. Only the native model behind these calls is fake.
function controlled() {
  const adapter = createControlledAdapter("fake", { ...fullCaps, imageInput: true });
  type Receiver = (options: StartOptions, input: TurnInput, steer: boolean) => void;
  let receive: Receiver | undefined;
  const start = adapter.start.bind(adapter);
  adapter.start = async (options) => {
    const handle = receive;
    assert(handle);
    const session = await start(options);
    const send = session.send.bind(session);
    assert(session.steer);
    const steer = session.steer.bind(session);
    session.send = async (input) => {
      handle(options, input, false);
      await send(input);
    };
    session.steer = async (input, meta) => {
      handle(options, input, true);
      await steer(input, meta);
    };
    return session;
  };
  return {
    adapter,
    listen(handler: Receiver) {
      receive = handler;
    },
  };
}

// Derive the action from the actual protected input, never from the expected
// motions. The Host may already have dispatched the provisional scroll.
async function respond(
  baseUrl: string,
  screen: StandardWindow,
  options: StartOptions,
  input: TurnInput,
  steer: boolean,
  signal: AbortSignal,
) {
  const { trial: t } = screen;
  const atMs = screen.now();
  const [instruction, context] = input.text.split("\n\nRamulus Live · ");
  const metadata = context?.split("\n").find((line) => line.startsWith("{"));
  const attachment = input.attachments?.[0];
  assert(
    instruction &&
      metadata &&
      context &&
      input.attachments?.length === 1 &&
      attachment?.kind === "image" &&
      attachment.mime === "image/png" &&
      attachment.filePath,
  );
  const { sessionId, liveRunId, frame } = JSON.parse(metadata);
  assert(
    sessionId === screen.sessionId && liveRunId && frame.frameSeq > 0 && frame.geometryEpoch === target.geometryEpoch,
  );
  const d: Delivery = {
    atMs,
    instruction,
    steer,
    frameSeq: frame.frameSeq,
    provisional: context.includes("provisional speech request"),
    hostScroll: context.includes("Host owns this single scroll"),
  };
  t.deliveries.push(d);
  if (d.hostScroll || t.scenario === "missing") return;

  // The provisional navigation path only moves the pointer. A spoken stop
  // must abort it while the first move is still awaiting its IPC receipt.
  const agentToken = options.env?.RAMULUS_AGENT_TOKEN;
  assert(agentToken);
  const { executeLivePlan } = createHostClient({ baseUrl, agentToken, retryDelaysMs: [] }).computer;
  assert(executeLivePlan);
  const steps: Record<string, unknown>[] = [];
  if (instruction === "指向设置") {
    steps.push({ kind: "pointer_move", nx: 0.2, ny: 0.4 }, { kind: "pointer_move", nx: 0.3, ny: 0.4 });
  } else if (instruction === click) {
    steps.push({ kind: "click", nx: t.scenario === "wrong-click" ? 0.7 : 0.3, ny: 0.4 });
  } else throw new Error("Unexpected instruction");
  // Let the adapter acknowledge the protected input before making a tool call.
  await sleep(1, undefined, { signal });
  d.plan = { steps: steps.length, atMs: screen.now() };
  try {
    const result = await executeLivePlan(
      sessionId,
      {
        liveRunId,
        planId: `speech-bench-${frame.frameSeq}`,
        steps,
        observedFrameSeq: frame.frameSeq,
        expectedGeometryEpoch: frame.geometryEpoch,
      },
      signal,
    );
    d.plan.status =
      result.stopped ??
      (result.completedSteps === steps.length &&
      result.results.every((r, i) => r.status === "confirmed" && r.kind === steps[i]?.kind)
        ? "confirmed"
        : "incomplete");
  } catch (e) {
    d.plan.status = code(e);
    if (t.scenario !== "interrupt" || d.plan.status !== "cancelled") throw e;
  } finally {
    d.plan.receiptMs = screen.now();
  }
}

type Rig = BenchHost & ReturnType<typeof controlled> & { workspaceId: string };

async function speak(rig: Rig, screen: StandardWindow, liveRunId: string, signal: AbortSignal) {
  const { client, workspaceId } = rig;
  const { sessionId, trial: t } = screen;
  const { scenario } = t;
  const barge = (pendingCommandId?: string) =>
    client.computer.triggerBargeIn(sessionId, "vad_speech_onset", signal, {
      liveRunId,
      ...(pendingCommandId ? { pendingCommandId } : {}),
    });
  let agentId: string | undefined;
  let serial = 0;
  for (let i = 0; i < (scenario === "repeat" ? 2 : 1); i++) {
    // Fixed PCM time axis. Waiting for a slow Host never pushes the end of
    // speech later and can never turn late input into a negative latency.
    const onsetMs = screen.now();
    const duration = scenario === "correction" ? clock.correctionMs + clock.correctionTailMs : clock.speechMs;
    const lastSampleMs = Number((onsetMs + duration).toFixed(3));
    const updates: Update[] = [];
    t.utterances.push({ onsetMs, lastSampleMs, updates });
    let previous: string | undefined;
    let previousTranscript: string | undefined;
    let accepted: string | undefined;
    let pendingId: string | undefined;
    const waitFor = async (ms: number) => {
      while (screen.now() < ms) await sleep(Math.max(1, ms - screen.now()), undefined, { signal });
      signal.throwIfAborted();
    };
    async function submit(update: Update, commandId: string) {
      const context = {
        computerSessionId: sessionId,
        computerLiveRunId: liveRunId,
        mentions: [],
        text: update.text,
        computerLiveSpeechPhase: update.phase,
      };
      update.sentMs = screen.now();
      const receipt = agentId
        ? await client.command("agent.send", { ...context, agentId, mode: "steer" }, commandId)
        : await client.command(
            "agent.create",
            {
              ...context,
              workspaceId,
              executor: rig.adapter.id,
              model: null,
              effort: null,
              permissionMode: "auto",
              parentId: null,
              guidanceScenario: "computer_live",
            },
            commandId,
          );
      if (signal.aborted) return;
      if (receipt.status !== "accepted" || receipt.commandId !== commandId || !receipt.result?.turnId) {
        t.error = receipt.error?.code ?? "invalid_receipt";
        return;
      }
      update.acceptedMs = screen.now();
      agentId ??= receipt.result.agentId;
      assert(agentId);
      accepted = update.text;
    }
    // Ordinary Host commands own their HTTP deadlines. The speech clock
    // can expire sooner, without retransmitting a command of unknown outcome.
    const waitPending = async () => {
      if (pendingId) await until(signal, () => pendingId === undefined);
      signal.throwIfAborted();
    };
    async function update(phase: Update["phase"], transcript: string) {
      signal.throwIfAborted();
      const atMs = screen.now();
      // An equivalent final is only suppressible once the original command
      // has a matching receipt. Never replay an uncertain command.
      if (phase === "final" && pendingId) await waitPending();
      const decision = decideLiveSpeech({
        text: transcript,
        phase,
        mode: "act",
        previous,
        previousTranscript,
        accepted,
      });
      const entry: Update = { phase, transcript, atMs, ...decision };
      updates.push(entry);
      if (entry.interrupt) {
        await barge(pendingId);
        entry.interruptedMs = screen.now();
      }
      if (entry.action !== "submit") return;
      if (entry.delayMs) await waitFor(atMs + entry.delayMs);
      await waitPending();
      if (t.error) return;
      previous = entry.text;
      previousTranscript = transcript;
      pendingId = `speech-${t.id}-${++serial}`;
      void submit(entry, pendingId)
        .catch((e) => {
          if (!signal.aborted) t.error = code(e);
        })
        .finally(() => {
          pendingId = undefined;
        });
    }
    await barge();
    await waitFor(onsetMs + clock.previewMs);
    let final = filler;
    if (scenario === "interrupt") {
      await update("preview", "指向设置");
      await until(signal, () => t.actions.length > 0 || !!t.error);
      await update("preview", "停");
      final = "停。";
    } else if (scenario === "final-scroll" || scenario === "wrong-direction") {
      await update("preview", "请");
      final = down;
    } else if (["preview", "filler-final", "repeat", "correction"].includes(scenario)) {
      await update("preview", down);
      if (scenario === "preview") final = down;
      if (scenario === "filler-final") {
        // Interim recognition can briefly retreat to an incomplete suffix.
        await waitFor(onsetMs + clock.fragmentMs);
        await update("preview", "向下滚动一");
        await waitFor(onsetMs + clock.fragmentMs + 50);
        await update("preview", "向下滚动一点");
      }
      if (scenario === "correction") {
        await waitFor(onsetMs + clock.correctionMs);
        await update("preview", "向下滚动，不对，向上滚动");
        final = "向下滚动，不对，向上滚动一下吧。";
      }
    } else {
      await update("preview", click);
      final = click;
    }
    await waitFor(lastSampleMs + clock.finalLagMs);
    await update("final", final);
    await waitPending();
    if (t.error) return;
  }
}

async function trial(rig: Rig, t: StandardTrial) {
  const {
    driver,
    client: { computer },
    adapter,
    workspaceId,
  } = rig;
  const { startLiveLoop, getLiveLoopStatus } = computer;
  assert(startLiveLoop && getLiveLoopStatus);
  const setup = AbortSignal.timeout(setupMs);
  const screen = new StandardWindow(t);
  driver.select(screen);
  const { id } = await computer.openSession(
    target.id,
    { workspaceId, mode: "live", liveSubMode: "act", reuse: false },
    setup,
  );
  screen.sessionId = id;
  const first = adapter.sessions.length;
  const tasks: Promise<void>[] = [];
  try {
    const start = await startLiveLoop(id, { provider: "standard_agent" }, setup);
    assert(start.running && start.effectiveProvider === "standard_agent" && start.liveRunId);
    const signal = AbortSignal.timeout(t.timeoutMs);
    rig.listen((options, input, steer) => {
      tasks.push(
        respond(rig.baseUrl, screen, options, input, steer, signal).catch((e) => {
          t.error = code(e);
        }),
      );
    });
    screen.started = performance.now();
    try {
      await speak(rig, screen, start.liveRunId, signal);
      const count = expected(t.scenario).length;
      await until(
        signal,
        () =>
          !!t.error ||
          (t.deliveries.length >= count &&
            t.actions.filter((a) => a.visibleMs !== undefined).length >= count &&
            t.actions.every((a) => a.ackMs !== undefined)),
      );
      await sleep(clock.settleMs, undefined, { signal });
    } catch (e) {
      if (signal.aborted || e === deadline) t.timedOut = true;
      else throw e;
    }
    await Promise.all(tasks);
    const status = await getLiveLoopStatus(id, AbortSignal.timeout(cleanupMs));
    t.instructions = status.instructionsSent ?? 0;
    if (status.toolFailures || status.sendFailures || status.lastError) t.error ??= status.lastError ?? "live_failure";
  } finally {
    for (const session of adapter.sessions.slice(first))
      session.emit({ type: "turn.done", status: "completed", message: null });
    const cleanup = AbortSignal.timeout(cleanupMs);
    try {
      await computer.closeSession(id, cleanup);
      await until(cleanup, () => t.actions.every((a) => a.ackMs !== undefined));
    } catch {
      t.error = "cleanup_failed";
    }
    t.elapsedMs = screen.started ? screen.now() : 0;
  }
}

serve<{ repeat: number; scenarios: Scenario[]; timeoutMs: number }>(async (home, { repeat, scenarios, timeoutMs }) => {
  const source = controlled();
  return withHost(home, [source.adapter], async (host) => {
    const workspaceId = (await host.client.snapshot(AbortSignal.timeout(setupMs))).workspaces.find(
      (w) => w.role === "home",
    )?.id;
    assert(workspaceId);
    const trials: StandardTrial[] = [];
    cases: for (let i = 0; i < repeat; i++) {
      for (const scenario of scenarios) {
        const t: StandardTrial = {
          id: trials.length + 1,
          scenario,
          timeoutMs,
          elapsedMs: 0,
          utterances: [],
          deliveries: [],
          instructions: 0,
          ipcInputs: 0,
          actions: [],
        };
        trials.push(t);
        try {
          await trial({ ...host, ...source, workspaceId }, t);
        } catch (error) {
          t.error = code(error);
        }
        if (t.error) console.error("Standard", scenario, t.id, t.error);
        if (t.error === "cleanup_failed") break cases;
      }
    }
    return { trials, settings: { clock, driverTiming, timeoutMs } };
  });
});
