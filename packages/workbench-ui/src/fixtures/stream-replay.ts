import { type ClientPerfSample, configureClientPerfInstrumentation, createHostDirectoryStore } from "@ramulus/client";
import type { Item, Turn } from "@ramulus/core";
import { configureWorkbenchPerfInstrumentation, type WorkbenchPerfSample } from "../perf-instrumentation.ts";
import { createFixtureClient, type FixtureClientOptions } from "./fixture-client.ts";
import { FIXTURE_SHOWCASE_AGENT as agentId } from "./fixture-data.ts";

type Source = Parameters<NonNullable<FixtureClientOptions["replay"]>["connect"]>[0];
export type ReplayScenario = "normal" | "gap" | "replay" | "disconnect" | "suspend";
const tailId = "replay-tail";
const rate = 60;
const historySizes = [1000, 10000, 50000];

// Each payload uses a fixed-width delta with a terminal sequence number.
// Count a rich update only once its last cell has reached the rendered table.
const columns = ["Field", "Type", "Default", "Nullable", "Source"];
const tableHeader = `${columns.join(" | ")}\n--- | --- | --- | --- | ---\n`;
const sequence = (n: number) => String(n).padStart(4, "0");
function tableDelta(n: number) {
  return `Field \`${sequence(n)}\` | Type \`int\` | **Default** \`0\` | Nullable \`no\` | \`db\` ${sequence(n)}\n`;
}

function matchesTable(node: Element | null | undefined, count: number) {
  const table = node?.querySelector("table");
  const heading = table?.querySelector("thead tr")?.children;
  const rows = table?.querySelector("tbody")?.children;
  if (!heading || (rows?.length ?? 0) !== count || heading.length !== columns.length) return false;
  if (!columns.every((name, col) => heading[col]?.textContent === name)) return false;
  if (!rows) return count === 0;
  for (let i = 0; i < count; i++) {
    const cells = rows[i]?.children;
    const id = sequence(i + 1);
    const expected = [`Field ${id}`, "Type int", "Default 0", "Nullable no", `db ${id}`];
    if (
      !cells ||
      cells.length !== expected.length ||
      !expected.every((text, col) => cells[col]?.textContent === text)
    ) {
      return false;
    }
    if (cells[0]?.querySelector("code")?.textContent !== id || !cells[2]?.querySelector("strong")) return false;
  }
  return true;
}

// The renderer can put a formatting newline after </p>. Do not trim or
// accept a matching substring.
function matchesParagraph(node: Element | null | undefined, expected: string) {
  const content = node?.textContent;
  return content === expected || content === `${expected}\n`;
}

function renderedTableSequence(last: Element | null | undefined) {
  // The pacer can reveal a whole row and part of the next one in one
  // frame. A partial last row must not conceal the preceding delivery.
  const marker = (row: Element | null | undefined) =>
    /^db (\d{4})$/.exec(row?.lastElementChild?.textContent ?? "")?.[1];
  return Number(marker(last) ?? marker(last?.previousElementSibling) ?? 0);
}

interface ReplayBatch {
  from: number;
  through: number;
  atMs: number;
  oldestWaitMs: number;
  hidden: boolean | null;
}

export function replayStats(values: readonly number[]) {
  const ordered = [...values].sort((a, b) => a - b);
  const at = (p: number) => ordered[Math.ceil(ordered.length * p) - 1] ?? null;
  return { samples: ordered.length, p50Ms: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99), maxMs: at(1) };
}

type ReplayInterval = Pick<PerformanceEntry, "startTime" | "duration">;

// Browsers can enqueue a frame that predates observer registration. Classify
// by the entry's timestamps, never by when its callback happened to run.
export function replayPhases(entries: readonly ReplayInterval[], firstInput: number) {
  const before: number[] = [];
  const overlapping: number[] = [];
  const during: number[] = [];
  for (const { startTime, duration } of entries) {
    if (startTime >= firstInput) during.push(duration);
    else if (startTime + duration <= firstInput) before.push(duration);
    else overlapping.push(duration);
  }
  return { before: replayStats(before), overlapping: replayStats(overlapping), during: replayStats(during) };
}

// rAF can pause for the entire hidden period. Split cadence at the event,
// even when no callback or text mutation observed the hidden state.
export function observeReplayCadence() {
  const visibility: { hidden: boolean; atMs: number }[] = [];
  const frameGaps: number[] = [];
  const domGaps: number[] = [];
  const resumeDelays: number[] = [];
  let previousFrame: number | null = null;
  let previousMutation: number | null = null;
  let visibleSince: number | null = null;
  const tabChange = () => {
    const hidden = document.hidden;
    const atMs = performance.now();
    visibility.push({ hidden, atMs });
    previousFrame = null;
    previousMutation = null;
    visibleSince = hidden ? null : atMs;
  };
  function frame(time: number) {
    if (document.hidden) {
      previousFrame = null;
    } else {
      if (previousFrame !== null) frameGaps.push(time - previousFrame);
      else if (visibleSince !== null) resumeDelays.push(performance.now() - visibleSince);
      previousFrame = time;
    }
    raf = requestAnimationFrame(frame);
  }
  let raf = requestAnimationFrame(frame);
  document.addEventListener("visibilitychange", tabChange);
  return {
    mutation() {
      if (document.hidden) return;
      const now = performance.now();
      if (previousMutation !== null) domGaps.push(now - previousMutation);
      previousMutation = now;
    },
    // The Workbench emits a separate callback sample using performance.now().
    includesFrame(durationMs: number) {
      return !document.hidden && (visibleSince === null || performance.now() - durationMs >= visibleSince);
    },
    report() {
      return {
        domGaps: replayStats(domGaps),
        frameCallbackIntervals: replayStats(frameGaps),
        resumeToFirstFrameCallback: replayStats(resumeDelays),
        visibility,
      };
    },
    stop() {
      document.removeEventListener("visibilitychange", tabChange);
      cancelAnimationFrame(raf);
    },
  };
}

async function until(ready: () => boolean, signal: AbortSignal, timeout = 10000) {
  const deadline = performance.now() + timeout;
  while (!ready()) {
    signal.throwIfAborted();
    if (performance.now() >= deadline) throw new Error("Replay timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function dataset(size: number, prefix: string) {
  const turns: Turn[] = [];
  const items: Item[] = [];
  // The constrained profile loads ten turns. Keep the requested item count across profiles.
  const width = Math.ceil((size - 1) / 9);
  const baseTime = Date.now() - 10;
  for (let i = 0; i < size; i++) {
    const tail = i === size - 1;
    const index = tail ? 10 : 1 + Math.floor(i / width);
    const startedAt = baseTime + index;
    const turnId = `replay-turn-${index}`;
    if (index > turns.length)
      turns.push({
        id: turnId,
        agentId,
        index,
        startedAt,
        endedAt: tail ? null : startedAt + 1,
        status: tail ? "running" : "completed",
        message: null,
      });
    items.push({
      id: tail ? tailId : `replay-item-${i}`,
      agentId,
      turnId,
      order: tail ? 1 : (i % width) + 1,
      createdAt: startedAt,
      kind: "agent_message",
      text: tail ? prefix : `Previous message ${i}`,
      streaming: tail,
    });
  }
  return { turns, items };
}

// The fixture drives the same HostStore, frame batcher and directory projection as a mounted client.
// No synthetic event or benchmark state is added to the product Host protocol.
export function createStreamReplay(
  size: number,
  options?: { timeline?: boolean; content?: "text" | "table"; recovery?: "page" | "incremental" },
) {
  if (!historySizes.includes(size)) throw new RangeError("Invalid replay history size");
  const rich = options?.content === "table";
  const prefix = rich ? tableHeader : "Replay";
  const deltaAt = rich ? tableDelta : (n: number) => ` ${sequence(n)}`;
  const width = deltaAt(1).length;
  const matchesBody = (node: Element | null | undefined, expected: string) =>
    rich ? matchesTable(node, (expected.length - prefix.length) / width) : matchesParagraph(node, expected);
  const { turns, items } = dataset(size, prefix);
  const tail = items.at(-1);
  if (tail?.kind !== "agent_message") throw new Error("Missing replay tail");
  const first = tail;
  let source!: Source;
  const client = createFixtureClient({
    latencyMs: 0,
    script: false,
    replay: {
      turns,
      items,
      incremental: options?.recovery === "incremental",
      connect: (handle) => {
        source = handle;
      },
    },
  });
  const reads = { snapshots: 0, conversations: 0, connections: 0 };
  const responses: {
    incremental: boolean;
    requestedIncremental: boolean;
    requestedSinceSeq: number | null;
    availableSeq: number | null;
    items: number;
    turns: number;
  }[] = [];
  const { snapshot, conversation, observe } = client;
  client.snapshot = (...args) => {
    reads.snapshots++;
    return snapshot(...args);
  };
  client.conversation = async (...args) => {
    reads.conversations++;
    const result = await conversation(...args);
    const query = args[1];
    responses.push({
      incremental: !!result.incremental,
      requestedIncremental: !!query && !(query instanceof AbortSignal) && !!query.incremental,
      requestedSinceSeq:
        query && !(query instanceof AbortSignal) && query.sinceSeq !== undefined ? query.sinceSeq : null,
      availableSeq: result.seq ?? null,
      items: result.items.length,
      turns: result.turns.length,
    });
    return result;
  };
  client.observe = (...args) => {
    reads.connections++;
    return observe(...args);
  };
  const store = createHostDirectoryStore(client, () => async () => new Response(null, { status: 404 }));
  let used = false;
  const controller = new AbortController();
  const { signal } = controller;

  function begin(count: number) {
    if (used || !Number.isInteger(count) || count < 6 || count > 3600) throw new Error("Invalid replay run");
    signal.throwIfAborted();
    used = true;
  }

  async function run(scenario: ReplayScenario, count = 3600, root?: HTMLElement) {
    begin(count);
    return segment(scenario, count, root, 0, options?.timeline === true);
  }

  // Keep one directory, live connection, running turn and mounted Workbench.
  // Seal each message through the fixture event stream. Bounded messages keep
  // the cost of rendering an ever-growing paragraph out of the soak test.
  async function runSeries(
    scenario: ReplayScenario,
    rounds: number,
    count = 3600,
    root?: HTMLElement,
    onRound?: (completed: number, report: Awaited<ReturnType<typeof segment>>) => void,
  ) {
    if (!Number.isInteger(rounds) || rounds < 1 || rounds > 30) throw new RangeError("Invalid replay rounds");
    begin(count);
    const reports = [];
    const started = performance.now();
    const betweenMessages: number[] = [];
    let lastMutation: number | undefined;
    for (let index = 0; index < rounds; index++) {
      signal.throwIfAborted();
      const report = await segment(scenario, count, root, index, false, (firstUpdate) => {
        const now = performance.now();
        if (firstUpdate && lastMutation !== undefined) betweenMessages.push(now - lastMutation);
        lastMutation = now;
      });
      reports.push(report);
      onRound?.(index + 1, report);
    }
    return {
      rounds: reports,
      elapsedMs: performance.now() - started,
      delivered: reports.reduce((n, r) => n + r.delivered, 0),
      reads: { ...reads },
      betweenMessages: replayStats(betweenMessages),
    };
  }

  async function segment(
    scenario: ReplayScenario,
    count: number,
    root: HTMLElement | undefined,
    index: number,
    timeline: boolean,
    onMutation?: (firstUpdate: boolean) => void,
  ) {
    const item = index
      ? { ...first, id: `${tailId}-${index + 1}`, order: first.order + index, createdAt: Date.now(), text: prefix }
      : first;
    const samples = new Map<ClientPerfSample["stage"] | WorkbenchPerfSample["stage"], number[]>();
    const slowFrames = {
      duration: [] as number[],
      scripts: [] as number[],
      forcedLayout: [] as number[],
      styleAndLayout: [] as number[],
    };
    const frameTimes: ReplayInterval[] = [];
    let slowFrameObserver: PerformanceObserver | undefined;
    function slowFrame(entry: PerformanceEntry) {
      frameTimes.push({ startTime: entry.startTime, duration: entry.duration });
      const frame = entry as PerformanceEntry & {
        styleAndLayoutStart?: number;
        scripts?: { duration: number; forcedStyleAndLayoutDuration?: number }[];
      };
      slowFrames.duration.push(entry.duration);
      if (frame.scripts) {
        slowFrames.scripts.push(frame.scripts.reduce((n, s) => n + s.duration, 0));
        slowFrames.forcedLayout.push(frame.scripts.reduce((n, s) => n + (s.forcedStyleAndLayoutDuration ?? 0), 0));
      }
      if (frame.styleAndLayoutStart)
        slowFrames.styleAndLayout.push(Math.max(0, entry.startTime + entry.duration - frame.styleAndLayoutStart));
    }
    const sent: number[] = [];
    const drift: number[] = [];
    const published: number[] = [];
    const committed: number[] = [];
    // Only keep per-batch metadata on request. Each stage can advance at most
    // once per input, even when other parts of the page continue to mutate.
    const batches = timeline ? { published: [] as ReplayBatch[], rendered: [] as ReplayBatch[] } : null;
    // A partial row may visibly advance without completing a delivery. Keep
    // those timestamps separate from the complete-row cadence and latency.
    const tableProgressMs = batches && rich && root ? ([] as number[]) : null;
    const longTasks: ReplayInterval[] = [];
    function longTask({ startTime, duration }: PerformanceEntry) {
      longTasks.push({ startTime, duration });
    }
    let cadence: ReturnType<typeof observeReplayCadence> | undefined;
    const memory: Array<{ atMs: number; heapBytes: number; rssBytes?: number }> = [];
    const sampleMemory = () => {
      const atMs = performance.now();
      const heap = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
      if (heap && Number.isFinite(heap.usedJSHeapSize)) memory.push({ atMs, heapBytes: heap.usedJSHeapSize });
      else if (!root) {
        const runtime = (
          globalThis as typeof globalThis & { process?: { memoryUsage?: () => { heapUsed: number; rss: number } } }
        ).process;
        const usage = runtime?.memoryUsage?.();
        if (usage) memory.push({ atMs, heapBytes: usage.heapUsed, rssBytes: usage.rss });
      }
    };
    let observed: MutationObserver | undefined;
    let longTaskObserver: PerformanceObserver | undefined;
    let unsubscribe: (() => void) | undefined;
    const row = () => root?.querySelector<HTMLElement>(`[data-msg-role="assistant"][data-find-entry$="${item.id}"]`);
    const sink = (sample: ClientPerfSample | WorkbenchPerfSample) => {
      if (sample.stage === "gpuFrame" && cadence && !cadence.includesFrame(sample.durationMs)) return;
      const list = samples.get(sample.stage) ?? [];
      list.push(sample.durationMs);
      samples.set(sample.stage, list);
    };
    configureClientPerfInstrumentation({ sink });
    configureWorkbenchPerfInstrumentation({ sink });
    try {
      await until(() => store.getState().connection === "live", signal);
      const id = store.getState().agents.find((a) => a.id.endsWith(`~${agentId}`))?.id;
      if (!id) throw new Error("Missing scoped fixture agent");
      if (index === 0) {
        if (root) {
          await until(() => !document.hidden && !!root.firstElementChild, signal, 60000);
          window.dispatchEvent(new CustomEvent("ramulus:deep-link", { detail: { agentId: id } }));
        }
        store.setObservedAgents?.([id]);
        await store.loadConversation(id);
      } else {
        source.commit(item);
      }
      const view = () => store.getConversation?.(id);
      const text = () => {
        const last = view()?.items.at(-1);
        return last?.kind === "agent_message" ? last.text : "";
      };
      await until(() => view()?.status === "ready" && !view()?.cached, signal);
      if (index) await until(() => view()?.items.length === size + index, signal);
      if (view()?.items.length !== size + index || text() !== prefix)
        throw new Error(`Unexpected replay history (${view()?.items.length ?? 0} items, tail length ${text().length})`);
      let start = 0;
      const record = (values: number[], n: number, trace?: ReplayBatch[]) => {
        if (n <= values.length || n > sent.length || !Number.isInteger(n)) return;
        const now = performance.now();
        const oldest = sent[values.length];
        if (trace && oldest !== undefined) {
          trace.push({
            from: values.length + 1,
            through: n,
            atMs: now - start,
            oldestWaitMs: now - oldest,
            hidden: root ? document.hidden : null,
          });
        }
        for (let i = values.length; i < n; i++) {
          const start = sent[i];
          if (start !== undefined) values.push(now - start);
        }
      };
      unsubscribe = store.subscribeConversation?.(id, () =>
        record(published, (text().length - prefix.length) / width, batches?.published),
      );
      if (root) {
        const body = () => row()?.querySelector(".md");
        let nextOpen = performance.now() + 1500;
        await until(
          () => {
            if (document.hidden) return false;
            if (matchesBody(body(), prefix)) return true;
            // Mount effects and restored navigation may finish after the first deep link.
            if (index === 0 && performance.now() >= nextOpen) {
              nextOpen = performance.now() + 2000;
              window.dispatchEvent(new CustomEvent("ramulus:deep-link", { detail: { agentId: id } }));
            }
            return false;
          },
          signal,
          60000,
        );
        let lastRowText = "";
        const update = () => {
          if (!sent.length || committed.length === count) return;
          const markdown = body();
          const last = rich ? markdown?.querySelector("table tbody")?.lastElementChild : null;
          const n = rich
            ? renderedTableSequence(last)
            : Number(/ (\d{4})\s*$/.exec(markdown?.textContent ?? "")?.[1] ?? 0);
          if (tableProgressMs && last && !document.hidden) {
            const text = last.textContent ?? "";
            // A new row can have the same partial prefix as its predecessor.
            if ((text && text !== lastRowText) || (n > committed.length && n <= sent.length))
              tableProgressMs.push(performance.now() - start);
            lastRowText = text;
          }
          if (n <= committed.length || n > sent.length) return;
          onMutation?.(committed.length === 0);
          record(committed, n, batches?.rendered);
          cadence?.mutation();
        };
        observed = new MutationObserver(update);
        observed.observe(root, { subtree: true, characterData: true, childList: true });
        if (globalThis.PerformanceObserver?.supportedEntryTypes.includes("longtask")) {
          longTaskObserver = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) longTask(entry);
          });
          longTaskObserver.observe({ type: "longtask" });
        }
        if (globalThis.PerformanceObserver?.supportedEntryTypes.includes("long-animation-frame")) {
          slowFrameObserver = new PerformanceObserver((list) => {
            for (const e of list.getEntries()) slowFrame(e);
          });
          slowFrameObserver.observe({ type: "long-animation-frame" });
        }
        cadence = observeReplayCadence();
      }
      samples.clear();
      sampleMemory();
      const initialConnections = reads.connections;
      const initialConversations = reads.conversations;
      const initialResponses = responses.length;
      start = performance.now();
      const midway = Math.floor(count / 2);
      let expected = prefix;
      let suspended = false;
      for (let i = 0; i < count; i++) {
        const target = start + (1000 * (i + 1)) / rate;
        while (performance.now() < target)
          await new Promise((resolve) => setTimeout(resolve, Math.max(1, target - performance.now())));
        signal.throwIfAborted();
        const delta = deltaAt(i + 1);
        const event = {
          type: "item.delta",
          agentId,
          itemId: item.id,
          field: "text",
          offset: expected.length,
          delta,
        } as const;
        expected += delta;
        item.text = expected;
        sent.push(performance.now());
        drift.push(performance.now() - target);
        if ((i + 1) % rate === 0) sampleMemory();
        if (i === midway && scenario === "disconnect") source.disconnect();
        if (i === midway && scenario === "suspend") {
          store.directory.suspend?.();
          suspended = true;
        }
        if (i === midway + 1 && suspended) {
          store.directory.resume?.();
          suspended = false;
        }
        if (i !== midway || scenario !== "gap") source.delta(event);
        if (i === midway && scenario === "replay") source.delta(event);
      }
      // Check the delta stream before the durable item can overwrite a corrupt projection.
      if (scenario === "gap" || scenario === "disconnect" || scenario === "suspend")
        await until(() => reads.conversations > initialConversations && responses.length > initialResponses, signal);
      if (scenario === "disconnect" || scenario === "suspend")
        await until(() => reads.connections > initialConnections && store.getState().connection === "live", signal);
      await until(() => text() === expected && published.length === count, signal);
      if (root)
        await until(() => committed.length === count && matchesBody(row()?.querySelector(".md"), expected), signal);
      const beforeCommit = text() === expected;
      const commitStarted = performance.now();
      source.commit({ ...item, text: expected, streaming: false });
      await until(() => {
        const tail = view()?.items.at(-1);
        return tail?.kind === "agent_message" && !tail.streaming && tail.text === expected;
      }, signal);
      // The final text is already visible before commit. Wait for the terminal
      // render too, or a stale streaming row could appear to be complete.
      if (root) {
        await until(
          () => {
            const markdown = row()?.querySelector(".md");
            return (
              !!markdown &&
              matchesBody(markdown, expected) &&
              !markdown.hasAttribute("data-streaming") &&
              !document.hidden
            );
          },
          signal,
          60000,
        );
      }
      const commitObservedMs = performance.now() - commitStarted;
      sampleMemory();
      if (longTaskObserver) for (const entry of longTaskObserver.takeRecords()) longTask(entry);
      if (slowFrameObserver) for (const entry of slowFrameObserver.takeRecords()) slowFrame(entry);
      const firstInput = sent[0] ?? start;
      return {
        size,
        historyLength: view()?.items.length,
        recovery: { mode: options?.recovery ?? "page", responses: responses.slice(initialResponses) },
        itemId: item.id,
        scenario,
        content: rich ? "table" : "text",
        plannedRate: rate,
        timeline: batches ? { inputsMs: sent.map((value) => value - start), ...batches, tableProgressMs } : null,
        memorySamples: memory.length ? memory : null,
        delivered: sent.length,
        elapsedMs: performance.now() - start,
        reads: { ...reads },
        beforeCommit,
        commitObservedMs,
        finalTextVerified: text() === expected,
        deliveryLateness: replayStats(drift),
        sdkLatency: replayStats(published),
        stages: Object.fromEntries(
          [...samples].map(([k, v]) => [k === "gpuFrame" ? "workbenchFrameCallback" : k, replayStats(v)]),
        ),
        renderer: cadence
          ? {
              domVerified: true,
              domLatency: replayStats(committed),
              ...cadence.report(),
              longTasks: longTaskObserver ? replayStats(longTasks.map((task) => task.duration)) : null,
              byFirstInput: {
                longTasks: longTaskObserver ? replayPhases(longTasks, firstInput) : null,
                slowFrames: slowFrameObserver ? replayPhases(frameTimes, firstInput) : null,
              },
              slowFrames: slowFrameObserver
                ? Object.fromEntries(Object.entries(slowFrames).map(([key, values]) => [key, replayStats(values)]))
                : null,
              compositorTrace: null,
            }
          : null,
      };
    } finally {
      observed?.disconnect();
      longTaskObserver?.disconnect();
      slowFrameObserver?.disconnect();
      configureWorkbenchPerfInstrumentation();
      cadence?.stop();
      unsubscribe?.();
      configureClientPerfInstrumentation();
    }
  }
  return {
    client,
    store,
    run,
    runSeries,
    dispose() {
      controller.abort();
      store.dispose?.();
      client.dispose();
    },
  };
}
