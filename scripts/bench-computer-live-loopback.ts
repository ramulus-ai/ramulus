/** Child process only. The parent supplies a new HOME and no inherited credentials. */
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createDefaultLiveRealtimeAdapter,
  type LiveRealtimeAdapterFactory,
} from "../apps/host/src/computer/live-runner.ts";
import type { HostClient } from "../packages/client/src/host-client.ts";
import { cleanupMs, deadline, serve, setupMs, until, withHost } from "./bench-computer-live-host.ts";
import { openModel, RealtimePeer, sequenceStepMs, stepMs } from "./bench-computer-live-model.ts";
import { driverTiming, lookaheadClickMs, type openDriver, Screen, target } from "./bench-computer-live-target.ts";
import { interrupted, type Protocol, scenarios, stopping, type Trial } from "./bench-computer-live-trace.ts";

const modelName = "scripted-realtime";
const settleMs = 130;
const enableMs = 260;

async function runTrial(
  computer: HostClient["computer"],
  driver: Awaited<ReturnType<typeof openDriver>>,
  model: Awaited<ReturnType<typeof openModel>>,
  protocol: Protocol,
  trial: Trial,
  paintMs: number,
  compact = false,
) {
  const { startLiveLoop, sendLiveInstruction, getLiveLoopStatus } = computer;
  assert(startLiveLoop && sendLiveInstruction && getLiveLoopStatus);
  const setup = AbortSignal.timeout(setupMs);
  const screen = new Screen(trial, paintMs);
  const peer = new RealtimePeer(trial, protocol, () => screen.now(), compact);
  driver.select(screen);
  model.select(peer);
  const { id } = await computer.openSession(target.id, { mode: "live", liveSubMode: "act", reuse: false }, setup);
  screen.sessionId = id;
  let enableTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const start = await startLiveLoop(
      id,
      { provider: "openai_realtime", endpointUrl: model.endpointUrl, model: modelName, maxFps: 15 },
      setup,
    );
    assert(
      start.running && start.effectiveProvider === "openai_realtime" && start.liveRunId,
      "Loopback Live startup failed",
    );
    const liveRunId = start.liveRunId;
    const tool = protocol === "plan" ? "computer_plan" : "computer_act";
    if (!peer.tools.has(tool)) {
      trial.error = `unsupported_${tool}`;
      return;
    }
    await until(setup, () => peer.blank);
    const { scenario } = trial;
    const signal = AbortSignal.timeout(trial.timeoutMs);
    const send = (commandId: string, text: string) => sendLiveInstruction(id, { commandId, liveRunId, text }, signal);
    screen.reveal();
    const instruction = trial.lookahead
      ? "Click left once, then locate the remaining button without acting."
      : scenario === "move-move-click"
        ? "Point at the right button, then the left button, then click the left button once"
        : scenario === "wait-click"
          ? "Click Continue once it is enabled"
          : "Click left";
    if (scenario === "wait-click") {
      enableTimer = setTimeout(() => {
        screen.enable();
        driver.notify("damage.event");
      }, enableMs);
    }
    driver.notify("damage.event");
    try {
      trial.failedAt = "instruction";
      const accepted = await send("initial", instruction);
      trial.acceptedMs = screen.now();
      assert(accepted.liveRunId === liveRunId);
      if (scenario === "replay") await send("initial", "Click left");
      trial.failedAt = "frame";
      await until(signal, () => !!peer.pixels && peer.requests.length > 0 && peer.text.length > 0);
      assert.equal(peer.text[0], instruction);
      // The single-action peer needs a fresh enabled image. The planned
      // peer can ask the Host to wait while the button is still disabled.
      if (scenario === "wait-click" && protocol === "single")
        await until(signal, () => peer.pixels?.[40 * 101 + 31] === 64);

      if (interrupted(scenario)) {
        trial.failedAt = "interruption";
        const original = await peer.begin("click", true);
        await sleep(stepMs / 2);
        const status = () => getLiveLoopStatus(id, signal);
        assert.equal((await status()).state, "acting");
        trial.interruptMs = screen.now();
        if (scenario === "correction") {
          await send("correction", "Click right");
          await until(signal, () => peer.requests.length >= 2 && peer.text[1] === "Click right");
        } else if (scenario === "takeover") {
          driver.notify("physical.preempt");
        } else {
          original.cancel();
          while ((await status()).state !== "listening") await sleep(2);
          trial.cancelledMs = screen.now();
        }
        await until(signal, () => trial.cancelledMs !== undefined);
        // Race stale, valid-looking tail output against the new turn.
        original.finish();
        if (stopping(scenario)) {
          await sleep(settleMs);
          const session = await computer.getSession(id, signal);
          const paused = scenario === "takeover";
          assert.equal(Boolean(session.preempted), paused);
          assert.equal((await status()).state, paused ? "paused" : "listening");
          if (screen.read(30) === 64 && screen.read(70) === 64) trial.visibleMs = screen.now();
          delete trial.failedAt;
          return;
        }
      }

      const turns =
        protocol === "single" && scenario === "move-move-click"
          ? (["pointer_move", "pointer_move", "click"] as const)
          : protocol === "single" && scenario === "move-click"
            ? (["pointer_move", "click"] as const)
            : (["click"] as const);
      for (const kind of turns) {
        trial.failedAt = "receipt";
        const turn = await peer.begin(kind);
        if (protocol === "plan") await sleep(scenario === "move-move-click" ? sequenceStepMs : stepMs);
        turn.finish();
        await until(signal, () => !!trial.error || turn.call.receiptMs !== undefined);
        if (trial.error || turn.call.error) return;
        // The baseline's next call must be solicited by the production Host.
        trial.failedAt = "continuation";
        await until(signal, () => peer.requests.length > peer.calls.size);
      }
      trial.failedAt = "visible";
      await until(signal, () => trial.visibleMs !== undefined || trial.actions.some((a) => a.verdict === "wrong"));
      trial.failedAt = "feedback";
      if (trial.visibleMs !== undefined) await until(signal, () => trial.feedbackMs !== undefined);
      await sleep(settleMs);
      delete trial.failedAt;
      if (peer.requests.length !== peer.calls.size + 1) trial.error = "unexpected_continuation";
    } catch (error) {
      if (signal.aborted || error === deadline) {
        // Keep the failed trial in the report even when a timer fires slightly early.
        trial.timedOut = true;
        while (screen.now() < trial.timeoutMs) await sleep(1);
      } else throw error;
    }
  } finally {
    try {
      clearTimeout(enableTimer);
      await computer.closeSession(id, AbortSignal.timeout(cleanupMs));
      // Include a dispatched move still settling after an interrupt.
      await until(AbortSignal.timeout(cleanupMs), () => trial.actions.every((a) => a.ackMs !== undefined));
    } catch {
      trial.failedAt = "cleanup";
      trial.error ??= "cleanup_failed";
    }
    if (screen.started) trial.elapsedMs = screen.now();
  }
}

serve<{
  protocols: Protocol[];
  repeat: number;
  timeoutMs: number;
  lookahead?: boolean;
  latePaint?: boolean;
  sequence?: boolean;
  compact?: boolean;
}>(async (home, { protocols, repeat, timeoutMs, lookahead, latePaint, sequence, compact }) => {
  const paintMs = lookahead && latePaint ? 40 : driverTiming.paintMs;
  const model = await openModel();
  process.env.OPENAI_REALTIME_URL = model.endpointUrl;
  // Loopback is not an official endpoint. Enable only the concurrent
  // response capability on this isolated socket. Keep all wire logic.
  const concurrent: LiveRealtimeAdapterFactory = (kind) => {
    const adapter = createDefaultLiveRealtimeAdapter(kind);
    return {
      ...adapter,
      connect(config) {
        assert.equal(kind, "openai_realtime");
        assert.equal(config.endpointUrl, model.endpointUrl);
        return adapter.connect({ ...config, concurrentPlanning: true });
      },
    };
  };
  try {
    return await withHost(
      home,
      [],
      async ({ client: { computer }, driver }) => {
        const runs = protocols.map((protocol) => ({ protocol, trials: [] as Trial[] }));
        trials: for (let i = 0; i < repeat; i++) {
          for (const scenario of lookahead
            ? (["click"] as const)
            : sequence
              ? (["move-move-click"] as const)
              : scenarios) {
            for (const row of runs) {
              if (row.trials[0]?.error?.startsWith("unsupported_")) continue;
              const trial: Trial = {
                id: row.trials.length + 1,
                scenario,
                timeoutMs: scenario === "timeout" ? Math.min(600, timeoutMs) : timeoutMs,
                elapsedMs: 0,
                failedAt: "setup",
                instructions: 0,
                ...(lookahead ? { lookahead: {} } : {}),
                actions: [],
                calls: [],
              };
              row.trials.push(trial);
              try {
                await runTrial(computer, driver, model, row.protocol, trial, paintMs, compact);
              } catch (e) {
                trial.error = e instanceof Error && /^[a-zA-Z0-9_]+$/.test(e.name) ? e.name : "trial_failed";
                console.error(
                  `${row.protocol} ${scenario} #${trial.id}: ${trial.error}`,
                  e instanceof Error
                    ? e.stack?.split("\n").find((s) => s.includes("bench-computer-live-loopback.ts"))
                    : "",
                );
              }
              if (trial.failedAt === "cleanup") break trials;
            }
          }
        }
        return {
          runs,
          settings: {
            modelName,
            stepMs: sequence ? sequenceStepMs : stepMs,
            ...(sequence ? { planEncoding: compact ? "path" : "steps" } : {}),
            driverTiming: lookahead ? { ...driverTiming, clickMs: lookaheadClickMs, paintMs } : driverTiming,
            maxFps: 15,
            settleMs,
            enableMs,
            ...(lookahead ? { lookahead: true } : {}),
          },
        };
      },
      lookahead ? concurrent : undefined,
    );
  } finally {
    await model.close();
  }
});
