import { afterEach, expect, it, vi } from "vitest";
import { runCli } from "./cli.ts";
import { resolveSingleTarget, resolveTargets } from "./framework/client.ts";

vi.mock("./framework/client.ts", async (original) => ({
  ...(await original<typeof import("./framework/client.ts")>()),
  resolveTargets: vi.fn(),
  resolveSingleTarget: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

type SnapshotRequest = { compact?: boolean; deferHeavy?: boolean; archivedLimit?: number };
function hosts(count: number, ignoreOptions = false) {
  const requests: (SnapshotRequest | undefined)[] = [];
  let bytes = 0;
  const targets = Array.from({ length: count }, (_, i) => {
    const host = { id: `h${i}`, name: `Host ${i}`, status: "online", version: "1", dataEpoch: "e" };
    const project = { id: `p${i}`, hostId: host.id, name: "Example", groupKey: null };
    const shared = { hostId: host.id, projectId: project.id, name: "Workspace", branch: "main", path: "/test" };
    const workspaces = [
      { ...shared, id: `w${i}`, archived: false },
      { ...shared, id: `old${i}`, archived: true },
    ];
    const agent = {
      id: `a${i}`,
      title: `Agent ${i}`,
      workspaceId: `w${i}`,
      state: "running",
      attention: null,
      archived: false,
      updatedAt: i,
      executor: "agent",
    };
    const snapshot = async (_signal?: AbortSignal, options?: SnapshotRequest) => {
      requests.push(options);
      const opts = ignoreOptions ? undefined : options;
      const archived = {
        ...agent,
        id: `archive${i}`,
        archived: true,
        updatedAt: 100 + i,
        ...(!opts?.compact && { usage: { turns: 7 } }),
      };
      const data = {
        host,
        projects: [project],
        workspaces,
        agents: opts?.archivedLimit === 0 ? [agent] : [agent, archived],
        executors: [{ readiness: { status: "ready" }, models: opts?.compact ? [] : ["m".repeat(4096)] }],
        library: opts?.deferHeavy ? [] : [{ body: "x".repeat(65536) }],
      };
      bytes += Buffer.byteLength(JSON.stringify(data));
      return data;
    };
    return { label: host.id, local: i === 0, client: { snapshot }, close: vi.fn() };
  });
  vi.mocked(resolveTargets).mockResolvedValue(targets as unknown as Awaited<ReturnType<typeof resolveTargets>>);
  return { requests, bytes: () => bytes, targets };
}

it.each([1, 8])("preserves CLI output and reduces snapshot bytes for %i Host(s)", async (count) => {
  for (const args of [
    ["status"],
    ["status", "--json", "--output-version", "2"],
    ["agent", "list", "--limit", "1"],
    ["agent", "list", "--limit", "1", "--json"],
    ["agent", "list", "--archived", "--json", "--limit", "1"],
    ["agent", "list", "--archived", "--json", "--output-version", "2"],
    ["workspace", "list", "--archived", "--limit", "2", "--json"],
    ["workspace", "list", "--project", "p0", "--limit", "1"],
    ["project", "list", "--json"],
  ]) {
    if (count > 1) args.push("--all-hosts");
    const legacy = hosts(count, true);
    const before = await runCli(args, {});
    expect(before.exitCode, before.stderr || before.stdout.slice(0, 300)).toBe(0);
    const current = hosts(count);
    const after = await runCli(args, {});
    expect(after).toEqual(before);
    expect(current.requests).toHaveLength(count);
    const archived = args[0] === "agent" && args.includes("--archived");
    for (const request of current.requests)
      expect(request).toEqual({
        compact: !archived || args.includes("--output-version"),
        deferHeavy: true,
        archivedLimit: archived ? 200 : 0,
      });
    expect(current.bytes()).toBeLessThan(legacy.bytes() / 4);
    for (const target of current.targets) expect(target.close).toHaveBeenCalledOnce();
  }
  for (const extra of [[], ["--full"], ["--output-version", "1"]]) {
    const current = hosts(count);
    const result = await runCli(["status", "--json", ...extra, ...(count > 1 ? ["--all-hosts"] : [])], {});
    expect(result.exitCode).toBe(0);
    expect(current.requests).toEqual(Array(count).fill(undefined));
    const data = JSON.parse(result.stdout).data;
    expect((count === 1 ? data : data[0]).library[0].body.length).toBe(65536);
  }
});

function terminal(streamTerminal: (...args: unknown[]) => AsyncGenerator<unknown>) {
  const close = vi.fn();
  const getTerminal = vi.fn(async () => ({ cursor: 55 }));
  const terminalBuffer = vi.fn(async () => ({ cursor: 55 }));
  vi.mocked(resolveSingleTarget).mockResolvedValue({
    client: { streamTerminal, getTerminal, terminalBuffer },
    close,
  } as unknown as Awaited<ReturnType<typeof resolveSingleTarget>>);
  return { close, getTerminal, terminalBuffer };
}
const wait = (...flags: string[]) => runCli(["terminal", "wait", "term", "--json", ...flags], {});

it("waits for exit through 100,000 packets without reading the body or stripping ANSI", async () => {
  let reads = 0;
  const { close } = terminal(async function* () {
    for (let i = 1; i <= 100_000; i++)
      yield {
        type: "data",
        cursor: i,
        get data() {
          reads++;
          return "\x1b[33mx";
        },
      };
    yield { type: "exit", exitCode: 17 };
  });
  const result = await wait("--exit");
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout).data).toEqual({ exited: true, terminalId: "term", exitCode: 17, cursor: 100000 });
  expect(reads).toBe(0);
  expect(close).toHaveBeenCalledOnce();
});

it("resumes an exit-only wait after clean EOF without fetching or reading output", async () => {
  const packet = (cursor: number) => ({
    type: "data",
    cursor,
    get data() {
      throw new Error("Exit-only wait read terminal output");
    },
  });
  let attempt = 0;
  const stream = vi.fn(async function* () {
    yield packet(60);
    if (++attempt === 1) return;
    yield packet(68);
    yield packet(60);
    yield { type: "exit", exitCode: 17 };
  });
  const { close, getTerminal, terminalBuffer } = terminal(stream);
  const result = await wait("--exit", "--from-end", "--timeout", "2s");
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout).data).toEqual({ exited: true, terminalId: "term", exitCode: 17, cursor: 68 });
  expect(getTerminal).toHaveBeenCalledOnce();
  expect(terminalBuffer).not.toHaveBeenCalled();
  expect(stream).toHaveBeenCalledTimes(2);
  expect(stream).toHaveBeenNthCalledWith(1, "term", expect.any(AbortSignal), { since: 55 });
  expect(stream).toHaveBeenNthCalledWith(2, "term", expect.any(AbortSignal), { since: 60 });
  expect(close).toHaveBeenCalledOnce();
});

it("cancels the clean EOF retry at the original deadline", async () => {
  vi.useFakeTimers();
  try {
    let opened = () => {};
    const started = new Promise<void>((resolve) => {
      opened = resolve;
    });
    const stream = vi.fn(async function* () {
      yield { type: "data", cursor: 60 };
      opened();
    });
    const { close } = terminal(stream);
    const pending = wait("--exit", "--timeout", "20ms");
    await started;
    await vi.advanceTimersByTimeAsync(19);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result.exitCode).toBe(5);
    expect(JSON.parse(result.stdout).error.code).toBe("wait_timeout");
    expect(stream).toHaveBeenCalledOnce();
    expect(stream).toHaveBeenCalledWith("term", expect.objectContaining({ aborted: true }), undefined);
    expect(close).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it.each(["ready", "r(?:ea|oo)dy$"])(
  "matches %s across clean EOF without repeating replayed line context before exit",
  async (pattern) => {
    let attempt = 0;
    const stream = vi.fn(async function* () {
      yield { type: "data", cursor: 60, data: "old\r\nre" };
      if (++attempt === 1) return;
      yield { type: "data", cursor: 68, data: "\x1b[32mady" };
      yield { type: "exit", exitCode: 1 };
    });
    const { terminalBuffer } = terminal(stream);
    const result = await wait("--pattern", pattern, "--from-end", "--exit");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).data).toMatchObject({
      matched: true,
      matchedLine: "ready",
      tail: "old\nready",
      cursor: 68,
    });
    expect(terminalBuffer).toHaveBeenCalledOnce();
    expect(stream).toHaveBeenNthCalledWith(1, "term", expect.any(AbortSignal), { since: 55 });
    expect(stream).toHaveBeenNthCalledWith(2, "term", expect.any(AbortSignal), { since: 60 });
  },
);

it("respects explicit cursors and the pre-existing match window, conflict and usage errors", async () => {
  const { terminalBuffer } = terminal(async function* () {
    yield { type: "data", cursor: 12, data: "rea" };
    yield { type: "data", cursor: 70000, data: `dy${"z".repeat(65536)}` };
    yield { type: "exit", exitCode: 4 };
  });
  const result = await wait("--pattern", "ready", "--from-end", "--since", "9");
  expect(JSON.parse(result.stdout).error.code).toBe("terminal_exited");
  expect(terminalBuffer).not.toHaveBeenCalled();
  const invalid = await wait("--pattern", "[");
  expect(JSON.parse(invalid.stdout).error.code).toBe("invalid_pattern");
});

it("continues a literal across a replay cursor while retaining exactly the previous match window", async () => {
  const stream = vi.fn(async function* () {
    yield { type: "data", cursor: 70009, data: "x".repeat(70000) };
    yield { type: "data", cursor: 70011, data: "re" };
    yield { type: "data", cursor: 70014, data: "ady" };
    yield { type: "exit", exitCode: 17 };
  });
  const { terminalBuffer } = terminal(stream);
  const result = await wait("--since", "9", "--from-end", "--pattern", "ready");
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout).data).toMatchObject({
    matched: true,
    cursor: 70014,
    matchedLine: `${"x".repeat(65531)}ready`,
  });
  expect(terminalBuffer).not.toHaveBeenCalled();
  expect(stream).toHaveBeenCalledWith("term", expect.any(AbortSignal), { since: 9 });
});
