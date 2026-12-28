import { marked } from "marked";
import { afterEach, expect, it, vi } from "vitest";
import { createStreamReplay, observeReplayCadence, replayPhases, replayStats } from "./stream-replay.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

it("distinguishes missing measurements from a zero delay", () => {
  expect(replayStats([])).toMatchObject({ samples: 0, p95Ms: null });
  expect(replayStats([1, 0, 3, 2])).toMatchObject({ samples: 4, p50Ms: 1, p95Ms: 3 });
  expect(() => createStreamReplay(900000)).toThrow(RangeError);
});

it("distinguishes work before, across and after the first actual input even for late reports", () => {
  const phases = replayPhases(
    [
      { startTime: 100, duration: 51 },
      { startTime: 10, duration: 90 },
      { startTime: 35, duration: 68 },
    ],
    100,
  );
  expect(phases.before).toMatchObject({ samples: 1, maxMs: 90 });
  expect(phases.overlapping).toMatchObject({ samples: 1, maxMs: 68 });
  expect(phases.during).toMatchObject({ samples: 1, maxMs: 51 });
});

it.each([false, true])("separates visible replay intervals across a hidden tab (hidden rAF: %s)", (hiddenFrame) => {
  let now = 10;
  let frame!: FrameRequestCallback;
  let requestId = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((callback) => {
    frame = callback;
    return ++requestId;
  });
  const cancel = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {});
  const change = (value: boolean) => {
    hidden.mockReturnValue(value);
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const cadence = observeReplayCadence();
  try {
    frame(now);
    cadence.mutation();
    now = 26;
    frame(now);
    cadence.mutation();
    expect(cadence.report().resumeToFirstFrameCallback.samples).toBe(0);

    now = 30;
    change(true);
    now = 3000;
    if (hiddenFrame) frame(now);
    cadence.mutation();
    expect(cadence.includesFrame(16)).toBe(false);

    now = 5030;
    change(false);
    now = 5037;
    frame(5036);
    cadence.mutation();
    expect(cadence.includesFrame(now - 26)).toBe(false);
    // A genuine long foreground interval must remain in both series.
    now = 5117;
    frame(5116);
    cadence.mutation();
    expect(cadence.includesFrame(80)).toBe(true);
    expect(cadence.report()).toMatchObject({
      frameCallbackIntervals: { samples: 2, p50Ms: 16, maxMs: 80 },
      domGaps: { samples: 2, p50Ms: 16, maxMs: 80 },
      resumeToFirstFrameCallback: { samples: 1, maxMs: 7 },
      visibility: [
        { hidden: true, atMs: 30 },
        { hidden: false, atMs: 5030 },
      ],
    });
  } finally {
    cadence.stop();
  }
  expect(cancel).toHaveBeenCalledWith(requestId);
  change(true);
  expect(cadence.report().visibility).toHaveLength(2);
});

it.each(["normal", "replay", "gap", "disconnect", "suspend"] as const)(
  "replays %s through a directory and a running turn",
  async (scenario) => {
    const replay = createStreamReplay(1000);
    try {
      replay.store.start();
      const run = await replay.run(scenario, 12);
      expect(run.timeline).toBeNull();
      expect(run).toMatchObject({
        delivered: 12,
        finalTextVerified: true,
        renderer: null,
        sdkLatency: { samples: 12 },
      });
      expect(run.stages["hostDirectory.projection"]?.samples).toBeGreaterThan(0);
      expect(run.stages["store.publish"]?.samples).toBeGreaterThan(0);
      expect(run.beforeCommit).toBe(true);
      expect(run.commitObservedMs).toBeGreaterThanOrEqual(0);
      if (scenario === "disconnect" || scenario === "suspend") expect(run.reads.connections).toBeGreaterThan(1);
      if (scenario === "gap") expect(run.reads.conversations).toBeGreaterThan(1);
      await expect(replay.run(scenario, 12)).rejects.toThrow("Invalid replay run");
    } finally {
      replay.dispose();
    }
  },
  20000,
);

it.each(["gap", "disconnect", "suspend"] as const)(
  "checks both the single live overlay and the authoritative fallback page on %s",
  async (scenario) => {
    for (const recovery of ["page", "incremental"] as const) {
      const replay = createStreamReplay(1000, { recovery, timeline: true });
      try {
        replay.store.start();
        const run = await replay.run(scenario, 18);
        expect(run).toMatchObject({ beforeCommit: true, finalTextVerified: true, historyLength: 1000, delivered: 18 });
        expect(run.timeline?.published.at(-1)?.through).toBe(18);
        expect(run.recovery.mode).toBe(recovery);
        const incremental = recovery === "incremental";
        expect(run.recovery.responses.length).toBeGreaterThan(0);
        for (const read of run.recovery.responses)
          expect(read).toEqual({
            requestedIncremental: true,
            incremental,
            requestedSinceSeq: expect.any(Number),
            availableSeq: expect.any(Number),
            items: incremental ? 1 : 1000,
            turns: incremental ? 1 : 10,
          });
      } finally {
        replay.dispose();
      }
    }
  },
  20000,
);

it("retains a single projection and commits separate messages across bounded rounds", async () => {
  const replay = createStreamReplay(1000, { timeline: true });
  try {
    replay.store.start();
    for (const rounds of [0, 1.5, 31, Number.NaN])
      await expect(replay.runSeries("normal", rounds, 6)).rejects.toThrow("Invalid replay rounds");
    const progress: number[] = [];
    const run = await replay.runSeries("normal", 3, 12, undefined, (n) => progress.push(n));
    expect(progress).toEqual([1, 2, 3]);
    expect(run.delivered).toBe(36);
    expect(run.reads).toEqual({ snapshots: 1, conversations: 1, connections: 1 });
    expect(run.rounds.map((r) => r.historyLength)).toEqual([1000, 1001, 1002]);
    expect(new Set(run.rounds.map((r) => r.itemId)).size).toBe(3);
    for (const r of run.rounds) {
      expect(r).toMatchObject({
        timeline: null,
        finalTextVerified: true,
        beforeCommit: true,
        sdkLatency: { samples: 12 },
      });
    }
    await expect(replay.run("normal", 6)).rejects.toThrow("Invalid replay run");
  } finally {
    replay.dispose();
  }
});

it("does not start a new message after a series is disposed", async () => {
  const replay = createStreamReplay(1000);
  const progress: number[] = [];
  try {
    replay.store.start();
    await expect(
      replay.runSeries("normal", 3, 6, undefined, (n) => {
        progress.push(n);
        replay.dispose();
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(progress).toEqual([1]);
  } finally {
    if (!progress.length) replay.dispose();
  }
});

it.each(["text", "table"] as const)(
  "waits for an exact terminal %s body and keeps contiguous delivery ranges through a gap",
  async (content) => {
    const replay = createStreamReplay(1000, { timeline: true, content });
    const root = document.createElement("div");
    root.innerHTML =
      '<div data-msg-role="assistant" data-find-entry="replay-tail"><div class="md"><p>Replay</p>\n</div></div>';
    const markdown = root.querySelector<HTMLElement>(".md")!;
    markdown.dataset.streaming = "true";
    document.body.append(root);
    let unsubscribe: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let corrected = false;
    const open = (event: Event) => {
      const id = (event as CustomEvent<{ agentId: string }>).detail.agentId;
      unsubscribe = replay.store.subscribeConversation?.(id, () => {
        const item = replay.store.getConversation?.(id)?.items.at(-1);
        if (item?.kind !== "agent_message") return;
        const draw = () => {
          if (content === "table") {
            markdown.innerHTML = marked.parse(item.text, { async: false });
            // Consecutive frames can each end halfway through the same
            // prefix of a different row. Completing the previous row counts.
            if (item.streaming && markdown.querySelector("tbody tr") && !item.text.endsWith("0012\n")) {
              markdown.querySelector("tbody")?.insertAdjacentHTML("beforeend", "<tr><td>Field</td></tr>");
            }
          } else markdown.textContent = `${item.text}\n`;
        };
        if (item.streaming) draw();
        else if (!timer) {
          delete markdown.dataset.streaming;
          if (content === "table") markdown.querySelector("td code")!.textContent = "wrong";
          else markdown.textContent = item.text + item.text;
          timer = setTimeout(() => {
            corrected = true;
            draw();
          }, 120);
        }
      });
    };
    window.addEventListener("ramulus:deep-link", open, { once: true });
    try {
      replay.store.start();
      const run = await replay.run("gap", 12, root);
      expect(run.content).toBe(content);
      expect(corrected).toBe(true);
      expect(run.renderer?.domVerified).toBe(true);
      expect(run.timeline?.inputsMs).toHaveLength(12);
      if (content === "table") {
        expect(run.timeline?.tableProgressMs?.length).toBe(run.timeline?.rendered.length);
      } else {
        expect(run.timeline?.tableProgressMs).toBeNull();
      }
      for (const batches of [run.timeline?.published, run.timeline?.rendered]) {
        let next = 1;
        for (const batch of batches ?? []) {
          expect(batch.from).toBe(next);
          expect(batch.through).toBeGreaterThanOrEqual(next);
          expect(batch.oldestWaitMs).toBeCloseTo(batch.atMs - (run.timeline?.inputsMs[next - 1] ?? -1));
          expect(batch.atMs).toBeGreaterThanOrEqual(run.timeline?.inputsMs[batch.through - 1] ?? Infinity);
          next = batch.through + 1;
        }
        expect(next).toBe(13);
      }
    } finally {
      if (timer) clearTimeout(timer);
      window.removeEventListener("ramulus:deep-link", open);
      unsubscribe?.();
      root.remove();
      replay.dispose();
    }
  },
  20000,
);
