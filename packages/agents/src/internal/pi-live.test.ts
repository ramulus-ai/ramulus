import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentLivePlan } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PiLivePlan, piLiveExtension } from "./pi-live.ts";

const dirs: string[] = [];
const name = "ramulus_live_plan";
const id = "call";
const start = { type: "toolcall_start", contentIndex: 1, id, toolName: name };
const steps = [
  { kind: "wait_control", role: "button", name: "Secret" },
  { kind: "click_control", role: "button", name: "Secret" },
];
const params = { steps };
const tool = { id, name, type: "toolCall", arguments: params };
const message = { role: "assistant", content: [{ type: "text", text: "ok" }, tool], stopReason: "toolUse" };

function harness(
  sequence = steps,
  pointingImageDigest?: string,
  upcomingWait?: AgentLivePlan["upcomingWait"],
  upcomingPoints?: AgentLivePlan["upcomingPoints"],
) {
  const currentTool = { ...tool, arguments: { steps: sequence } };
  const currentMessage = { ...message, content: [message.content[0], currentTool] };
  const dir = mkdtempSync(join(tmpdir(), "pi-live-"));
  dirs.push(dir);
  const push = vi.fn();
  const observed = vi.fn();
  const prepared = vi.fn();
  const prepare = vi.fn((_signal: AbortSignal) => ({ push, observed, prepared }));
  const plan: AgentLivePlan = {
    request: { liveRunId: "run", planId: "plan", observedFrameSeq: 3, expectedGeometryEpoch: 1 },
    sessionId: "session",
    prepare,
    inputSchema: { type: "object" },
    ...(pointingImageDigest ? { pointingImageDigest } : {}),
  };
  if (upcomingWait) plan.upcomingWait = upcomingWait;
  if (upcomingPoints) plan.upcomingPoints = upcomingPoints;
  const usage = vi.fn();
  const bridge = new PiLivePlan(dir, plan, usage);
  const stage = join(dir, "state.live");
  const file = join(dir, `state.${JSON.parse(readFileSync(stage, "utf8")).id}`);
  const update = (event: object) =>
    bridge.accept({ type: "message_update", assistantMessageEvent: { contentIndex: 1, ...event } });
  const finish = () => {
    update({ type: "toolcall_end", toolCall: currentTool });
    bridge.accept({ type: "message_end", message: currentMessage });
  };
  const delta = (s: string) => update({ type: "toolcall_delta", delta: s });
  return { bridge, plan, usage, dir, file, stage, prepared, prepare, push, observed, update, finish, delta };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Pi Live plan", () => {
  it("forwards only a bound wait hint with safe indices", () => {
    const { bridge, prepared, update, delta, finish } = harness();
    const hint = (seq: number, index: number, call = id) =>
      bridge.accept({
        type: "tool_execution_update",
        toolCallId: call,
        partialResult: { details: { ramulusLiveTargetReady: seq, afterInput: index } },
      });
    update(start);
    delta(JSON.stringify(params));
    hint(48, 1);
    finish();
    hint(48, 1, "other");
    hint(-1, 1);
    hint(48, 9);
    hint(48, 1);
    bridge.close();
    hint(48, 1);
    expect(prepared).toHaveBeenCalledExactlyOnceWith(48, 1);
  });
  it("passes only root argument fragments and retires the callback at tool end", () => {
    const { bridge, dir, file, stage, prepare, push, update, delta, finish } = harness();
    bridge.accept({ type: "message_update", parentToolCallId: "nested", assistantMessageEvent: start });
    expect(prepare).not.toHaveBeenCalled();
    update(start);
    const raw = JSON.stringify(params);
    delta(raw.slice(0, -4));
    expect(push).toHaveBeenCalledExactlyOnceWith(raw.slice(0, -4));
    expect(existsSync(file)).toBe(false);
    delta(raw.slice(-4));
    finish();
    expect(existsSync(stage)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8")).callId).toBe(id);
    for (const path of [file, stage]) expect(readFileSync(path, "utf8")).not.toContain("Secret");
    bridge.accept({ type: "tool_execution_end", toolCallId: id });
    expect(prepare.mock.calls[0]?.[0].aborted).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });
  it.each(["ok", "foreign", "failed", "no-image", "unbound"])(
    "acknowledges only the active protected view and its delivered tool result (%s)",
    (state) => {
      const { bridge, observed, update, delta, finish } = harness();
      expect(bridge.marker(false)).toBeUndefined();
      update(start);
      delta(JSON.stringify(params));
      if (state !== "unbound") finish();
      const marker = bridge.marker(false, true);
      if (state === "unbound") expect(marker).toBeUndefined();
      else {
        expect(marker).toContain(" during ");
        bridge.accept({
          type: "tool_execution_update",
          toolCallId: state === "foreign" ? "other" : id,
          partialResult: { details: { ramulusLiveObservation: marker } },
        });
        expect(bridge.consumed("wrong")).toBe(false);
        expect(bridge.consumed(marker ?? "")).toBe(state !== "foreign");
        expect(bridge.consumed(marker ?? "")).toBe(false);
      }
      bridge.accept({
        type: "tool_execution_end",
        toolCallId: state === "foreign" ? "other" : id,
        isError: state === "failed",
        result: { content: state === "no-image" ? [] : [{ type: "image" }], details: { ramulusLiveDuring: true } },
      });
      expect(observed).toHaveBeenCalledTimes(state === "ok" ? 1 : 0);
      bridge.close();
      expect(bridge.marker(true)).toBeUndefined();
    },
  );

  it.each(["wrong-index", "replaced", "truncated", "oversized", "aborted", "parallel", "foreign", "stop", "scope"])(
    "refuses incomplete or unrelated plans (%s)",
    (state) => {
      const { bridge, file, stage, prepare, update, delta, finish } = harness();
      if (state === "scope")
        prepare.mockImplementation(() => {
          throw new Error("revoked");
        });
      update(state === "foreign" ? { ...start, toolName: "other" } : start);
      if (state === "wrong-index") update({ type: "toolcall_delta", contentIndex: 0, delta: "{" });
      if (state === "parallel") update({ ...start, id: "extra" });
      if (state === "stop") bridge.close();
      if (state === "oversized") delta(" ".repeat(16385));
      delta(state === "truncated" ? "{" : JSON.stringify(params));
      if (state === "replaced" || state === "aborted") {
        update({ type: "toolcall_end", toolCall: tool });
        bridge.accept({
          type: "message_end",
          message:
            state === "aborted"
              ? { ...message, stopReason: "aborted" }
              : { ...message, content: [{}, { ...tool, arguments: { steps: [] } }] },
        });
      } else finish();
      expect(existsSync(file)).toBe(false);
      expect(existsSync(stage)).toBe(false);
      if (state !== "foreign") expect(prepare.mock.calls[0]?.[0].aborted).toBe(true);
    },
  );
});

// Substitute only the spawned CLI. A permission refusal ends without execute().
it("warms an empty stdin, waits for native execute and never retries an unknown delivery", async () => {
  const { dir, bridge, update, delta, finish, plan } = harness();
  const file = join(dir, "test.mjs");
  writeFileSync(
    file,
    `import { readFileSync } from "node:fs";
    const statePath = ${JSON.stringify(join(dir, "state"))};
    const process = { env: { RAMULUS_CLI_BIN: "/test/cli" } };
    export const writes = [], kills = [], starts = [];
    function execFile(bin, argv, options, cb) {
      starts.push(argv);
      return {exitCode:null,kill(){kills.push(true);cb(true)},stdin:{writable:true,on(){},end(s){writes.push(JSON.parse(s)); cb(true)}}};
    }
    ${piLiveExtension.replace('import { execFile } from "node:child_process";', "")}
    export {installLive};
  `,
  );
  const mod = await import(pathToFileURL(file).href);
  const hooks = new Map<string, (event?: unknown) => void>();
  const registerTool = vi.fn();
  mod.installLive({ registerTool, getAllTools: () => [], on: (key: string, fn: () => void) => hooks.set(key, fn) });
  const event = { systemPromptOptions: { selectedTools: ["read"] } };
  hooks.get("before_agent_start")?.(event);
  expect(event.systemPromptOptions.selectedTools).toEqual(["read", name]);
  expect(mod.starts).toEqual([["computer", "live", "plan", "session", "--input", "-", "--json"]]);
  update(start);
  const marker = bridge.marker(false);
  expect(marker).toContain(" view ");
  const input = {
    source: "rpc",
    streamingBehavior: "steer",
    text: `${marker}\nSecret`,
    images: [{ type: "image", data: "private" }],
  };
  const receive = hooks.get("input");
  expect(receive?.({ ...input, text: "operator correction" })).toBeUndefined();
  expect(receive?.({ ...input, source: "interactive" })).toBeUndefined();
  expect(receive?.(input)).toEqual({ action: "handled" });
  expect(bridge.consumed(marker ?? "")).toBe(true);
  expect(bridge.consumed(marker ?? "")).toBe(false);
  delta(JSON.stringify(params));
  finish();
  bridge.accept({ type: "tool_execution_start", toolCallId: id, toolName: name, args: params });
  expect(mod.writes).toEqual([]);
  const registered = registerTool.mock.calls[0]?.[0];
  expect(registered).toMatchObject({ defaultActive: false, exposure: "model-only" });
  await expect(registered.execute(id, params)).rejects.toThrow("unknown");
  await expect(registered.execute(id, params)).rejects.toThrow("No active");
  expect(mod.writes).toEqual([{ ...plan.request, steps }]);
  bridge.close();
  hooks.get("before_agent_start")?.(event);
  expect(event.systemPromptOptions.selectedTools).toEqual(["read"]);
  const denied = new PiLivePlan(dir, plan);
  hooks.get("before_agent_start")?.(event);
  denied.close();
  hooks.get("agent_settled")?.();
  expect(mod.writes).toHaveLength(1);
  expect(mod.kills).toHaveLength(1);
});

async function lookahead(h: ReturnType<typeof harness>) {
  const file = join(h.dir, "lookahead.mjs");
  writeFileSync(
    file,
    `import { readFileSync } from "node:fs";
      const statePath = ${JSON.stringify(join(h.dir, "state"))};
      const process = { env: { RAMULUS_CLI_BIN: "/test/cli" } };
      export let written, finish, stdout, exit;
      export const readers=[], closed=[], writes=[];
      function execFile(_, __, ___, cb){
        return {exitCode:null, stdout:{on(_,fn){stdout=fn;readers.push(fn)}}, kill(){closed.push(true);cb(true)}, stdin:{writable:true,on(){},end(s){
          written=JSON.parse(s);
          writes.push(written);
          exit=cb;
          finish=(stopped)=>cb(null,JSON.stringify({ok:true,data:{completedSteps:1,results:[{status:"confirmed"}],stopped}}));
        }}};
      }
      ${piLiveExtension.replace('import { execFile } from "node:child_process";', "")}
      export {installLive};
    `,
  );
  const mod = await import(pathToFileURL(file).href);
  const hooks = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
  const registerTool = vi.fn();
  mod.installLive({
    registerTool,
    getAllTools: () => [],
    getActiveTools: () => [name],
    setActiveTools: vi.fn(),
    on: (key: string, fn: (event: unknown, ctx?: unknown) => unknown) => hooks.set(key, fn),
  });
  return { mod, hooks, registerTool };
}

it.each([
  "match",
  "human",
  "steering",
  "unrelated",
  "newer",
  "missing",
  "tampered",
  "different call",
  "geometry",
  "different target",
  "expired",
  "failed",
])("keeps a late queued Pi frame behind its own receipt only when still relevant (%s)", async (state) => {
  const actions = { steps: [steps[1]!] };
  const h = harness(actions.steps, "digest");
  const { mod, hooks, registerTool } = await lookahead(h);
  hooks.get("before_agent_start")!({ systemPromptOptions: { selectedTools: [] } });
  const send = hooks.get("input")!;
  const steer = { source: "rpc", streamingBehavior: "steer" };
  const frame = { frameSeq: 5, geometryEpoch: 1, displayId: 1 };
  const view = {
    sessionId: "session",
    targetId: "target",
    controller: "none",
    events: state === "human" ? [{ by: "human" }] : [],
    frame,
  };
  const older = { type: "image", data: "ready" };
  const oldText = `${h.bridge.marker(false)}\nLive\n${JSON.stringify(view)}`;
  expect(send({ ...steer, images: [older], text: oldText })).toBeUndefined();
  h.update(start);
  h.delta(JSON.stringify(actions));
  h.finish();
  h.bridge.accept({ type: "tool_execution_start", toolCallId: id, toolName: name, args: actions });
  const done = registerTool.mock.calls[0]![0].execute(id, actions, new AbortController().signal, vi.fn(), {});
  await vi.waitFor(() => expect(mod.written?.steps).toEqual(actions.steps));
  const current = {
    ...view,
    frame: { ...frame, frameSeq: state === "newer" ? 4 : 6, geometryEpoch: state === "geometry" ? 2 : 1 },
    previousFrameSeq: state === "unrelated" ? 3 : 5,
    controller: "agent",
    targetId: state === "different target" ? "other" : "target",
    completedPlanInput: 1,
    events: [{ by: "agent" }],
  };
  if (state !== "missing")
    expect(
      send({
        ...steer,
        images: [{ type: "image", data: "clicked" }],
        text: `${h.bridge.marker(true)}\nLive\n${JSON.stringify(current)}`,
      }),
    ).toEqual({ action: "handled" });
  mod.finish(state === "failed" ? "cancelled" : undefined);
  const result = await done;
  hooks.get("tool_execution_end")!({ toolName: name });
  const receipt = {
    role: "toolResult",
    toolName: name,
    toolCallId: state === "different call" ? "foreign" : id,
    content: result.content,
  };
  const queued = {
    role: "user",
    content: [{ type: "text", text: oldText }, state === "tampered" ? { ...older, data: "other" } : older],
  };
  if (state === "steering") queued.content.push({ type: "text", text: "stop" });
  const messages = [receipt, queued];
  if (state === "expired") hooks.get("agent_settled")!({});
  expect(hooks.get("context")!({ messages })).toEqual(state === "match" ? { messages: [receipt] } : undefined);
  expect(messages).toHaveLength(2);
  h.bridge.close();
});

it.each([
  "match",
  "early-success",
  "partial-envelope",
  "mismatched-envelope",
  "stale",
  "steer",
  "cancel",
  "late",
  "rejected",
  "unavailable",
  "completed",
  "no-wait",
  "invalid",
  "changed-model",
  "tool-call",
  "stopped",
  "untrusted",
  "release",
  "moved",
  "human",
  "not-unique",
  "different-frame",
  "geometry",
  "changed-target",
  "missing-controls",
  "final-replaced",
])("isolates concurrent Pi target suggestions from plan delivery (%s)", async (state) => {
  const multi = [
    "release",
    "moved",
    "human",
    "not-unique",
    "different-frame",
    "geometry",
    "changed-target",
    "missing-controls",
    "final-replaced",
  ].includes(state);
  const actions = {
    steps: [
      { kind: "click_control", name: "First", role: "button" },
      ...(state === "no-wait" ? [] : [steps[0]!]),
      ...(multi ? [steps[1]!] : []),
    ],
  };
  const h = harness(actions.steps);
  const { mod, hooks, registerTool } = await lookahead(h);
  hooks.get("before_agent_start")!({ systemPromptOptions: { selectedTools: [] } });
  h.update(start);
  h.delta(JSON.stringify(actions));
  h.finish();
  const signal = new AbortController();
  let resolve!: (answer: object) => void;
  let reject!: (error: Error) => void;
  const pending = new Promise<object>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  const inference = { promise: pending, resolve, reject };
  const streamSimple = vi.fn((_model: object, _context: object, _opts: { signal: AbortSignal }) => ({
    result: () => inference.promise,
  }));
  const model = { id: "test", provider: "test", input: ["image"] };
  const ctx = { model, modelRegistry: state === "unavailable" ? {} : { streamSimple } };

  const update = vi.fn();
  const result = registerTool.mock.calls[0]![0].execute(id, actions, signal.signal, update, ctx);
  await vi.waitFor(() => expect(mod.written?.steps).toEqual(actions.steps));
  const send = hooks.get("input")!;
  const control = { name: "Secret", role: "button", center: [0.304, 0.789], enabled: false };
  const shared = { sessionId: "session", targetId: "target", controller: "agent", controls: { items: [control] } };
  const observation = {
    source: "rpc",
    streamingBehavior: "steer",
    images: [{ type: "image", data: "screen", mimeType: "image/png" }],
    text:
      h.bridge.marker(false, true) +
      "\nLive\n" +
      JSON.stringify({
        ...(multi ? shared : undefined),
        duringInput: true,
        planInput: 1,
        frame: { frameSeq: 14, geometryEpoch: 1 },
        activePlanInput: state === "completed" ? undefined : 1,
      }),
  };
  if (state === "untrusted") expect(send({ ...observation, text: "unrelated" })).toBeUndefined();
  else expect(send(observation)).toEqual({ action: "handled" });
  if (["completed", "unavailable", "no-wait", "untrusted"].includes(state)) {
    expect(streamSimple).not.toHaveBeenCalled();
    mod.finish();
    expect(JSON.stringify(await result)).not.toContain("nextTargetCandidate");
    return;
  }
  expect(streamSimple).toHaveBeenCalledOnce();
  const [selected, context, options] = streamSimple.mock.calls[0]!;
  expect(selected).toBe(model);
  expect(context).toMatchObject({
    tools: [],
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: JSON.stringify({ role: "button", name: "Secret" }) }, observation.images[0]],
      },
    ],
  });
  expect(options).toMatchObject({ maxRetries: 0, disableContinuation: true, cacheRetention: "none" });
  if (["early-success", "partial-envelope", "mismatched-envelope"].includes(state)) {
    const data = {
      completedSteps: 2,
      verificationPending: true,
      results: [
        { kind: state === "mismatched-envelope" ? "key_press" : "click_control", status: "sent" },
        { kind: "wait_control", status: "matched" },
      ],
    };
    const envelope = `${JSON.stringify({ schemaVersion: 1, command: "computer live plan", ok: true, data }, null, 2)}\n`;
    mod.stdout(envelope.slice(0, 2));
    await new Promise((resolve) => setImmediate(resolve));
    expect(options.signal.aborted).toBe(false);
    if (state !== "partial-envelope") mod.stdout(envelope.slice(2));
    await new Promise((resolve) => setImmediate(resolve));
    if (state === "early-success") {
      expect(options.signal.aborted).toBe(true);
      expect((await result).details).toMatchObject(data);
    } else {
      expect(options.signal.aborted).toBe(false);
      mod.finish("cancelled");
      expect((await result).details.stopped).toBe("cancelled");
    }
    return;
  }
  if (state === "steer") expect(send({ source: "rpc", streamingBehavior: "steer", text: "stop" })).toBeUndefined();
  if (state === "stale") send({ ...observation, text: `${h.bridge.marker(true)}\nNewer` });
  if (multi) {
    const newer = {
      ...shared,
      completedPlanInput: 1,
      previousFrameSeq: state === "different-frame" ? 16 : 14,
      frame: { frameSeq: 17, geometryEpoch: state === "geometry" ? 2 : 1 },
      targetId: state === "changed-target" ? "new" : shared.targetId,
      events: [{ by: state === "human" ? "human" : "agent", result: "sent" }],
      controls:
        state === "missing-controls"
          ? undefined
          : {
              items:
                state === "not-unique"
                  ? [control, control]
                  : state === "moved"
                    ? [{ ...control, center: [0.5, 0.5] }]
                    : [control],
            },
    };
    expect(send({ ...observation, text: `${h.bridge.marker(true)}\n${JSON.stringify(newer)}` })).toEqual({
      action: "handled",
    });
    expect(options.signal.aborted).toBe(state !== "release" && state !== "final-replaced");
  }
  if (state === "changed-model") ctx.model = { ...model, id: "different" };
  if (state === "cancel") {
    const cancelled = expect(result).rejects.toThrow();
    signal.abort();
    await cancelled;
    expect(options.signal.aborted).toBe(true);
    return;
  }
  if (["steer", "stale", "cancel"].includes(state)) expect(options.signal.aborted).toBe(true);
  if (state === "late") {
    mod.finish();
    expect(JSON.stringify(await result)).not.toContain("nextTargetCandidate");
    expect(options.signal.aborted).toBe(true);
  }
  if (state === "rejected") inference.reject(Error("unsupported"));
  else
    inference.resolve({
      stopReason: "stop",
      usage: { input: 2, output: 3 },
      content: [
        { type: "thinking", thinking: "do not leak" },
        { type: "text", text: state === "invalid" ? '{"nx":0.3,"ny":2}' : '{"nx":0.3,"ny":0.8}' },
        ...(state === "tool-call" ? [{ type: "toolCall", name: "danger" }] : []),
      ],
    });
  await new Promise((resolve) => setImmediate(resolve));
  if (state === "late") return;

  if (state === "release" || state === "final-replaced")
    expect(update).toHaveBeenCalledWith({ content: [], details: { ramulusLiveTargetReady: 17, afterInput: 1 } });
  if (state === "final-replaced") {
    expect(
      send({
        ...observation,
        text: `${h.bridge.marker(false, true)}\n{"planInput":2,"frame":{"frameSeq":18}}`,
        images: [{ ...observation.images[0], data: "final-view" }],
      }),
    ).toEqual({ action: "handled" });
    expect(options.signal.aborted).toBe(true);
  }
  mod.finish(state === "stopped" ? "live_control_timeout" : undefined);
  const response = await result;
  expect(streamSimple).toHaveBeenCalledOnce();
  expect(JSON.stringify(response)).not.toContain("do not leak");
  expect(JSON.stringify(response).includes("nextTargetCandidate")).toBe(state === "match" || state === "release");
  if (state === "release") expect(response.content.at(-1).text).toContain('"forFrameSeq":17,"nx":0.304,"ny":0.789');
  if (state === "final-replaced") {
    expect(JSON.stringify(response)).toContain("final-view");
    expect(response.details.ramulusLiveDuring).toBe(true);
  }
  if (state === "match") {
    expect(response.content.at(-1).text).toContain('"forFrameSeq":14');
    expect(response.details.ramulusLiveUsage).toMatchObject({ input: 2, output: 3 });
  }
});

it.each([
  "stream",
  "locator-cancel",
  "motion",
  "motion-mismatch",
  "motion-early",
  "motion-steer",
  "motion-replaced",
  "wrong-image",
  "denied",
  "malformed",
  "incomplete",
  "changed",
  "replaced",
  "multi-block",
  "unknown",
  "stopped",
  "steer",
  "route",
  "tool",
  "invalid-prefix",
  "unbound-compact",
  "expiry",
  "queue",
  "queue-expired",
  "queue-steer",
  "queue-replaced",
  "queue-stopped",
  "queue-unknown",
  "queue-route",
  "queue-rewrite",
  "queue-extra",
  "queue-bad",
  "queue-failed-final",
])("keeps streamed pointing behind one native approval and an ordered receipt (%s)", async (state) => {
  const h = harness(steps, createHash("sha256").update("window").digest("hex"));
  const file = join(h.dir, "point.mjs");
  writeFileSync(
    file,
    `
    import {readFileSync} from "node:fs";
    const statePath=${JSON.stringify(join(h.dir, "state"))};
    const process={env:{RAMULUS_CLI_BIN:"/test/cli"}};
    export const budget = new AbortController();
    const AbortSignal = {any: signals => globalThis.AbortSignal.any(signals), timeout: () => budget.signal};
    export const writes=[];
    export const clients=[];
    export let done;
    function execFile(_,__,___,cb){
      const client={used:false,killed:false};
      clients.push(client);
      return {exitCode:null,kill(){client.killed=true;cb(true)},stdin:{writable:true,on(){},end(s){
        const request=JSON.parse(s);
        client.used=true;
        writes.push(request);
        done=mode=>cb(mode==="unknown",JSON.stringify({ok:true,data:mode==="stopped"?
          {completedSteps:0,results:[],stopped:"stale_frame_nack",verificationPending:false}:
          {completedSteps:request.steps.length,results:request.steps.map(({kind})=>({kind,status:"sent"})),verificationPending:true}}));
      }}};
    }
    ${piLiveExtension.replace('import { execFile } from "node:child_process";', "")}
    export {installLive};
  `,
  );
  const mod = await import(pathToFileURL(file).href);
  const hooks = new Map<string, (event: unknown) => void>();
  const registerTool = vi.fn();
  mod.installLive({
    registerTool,
    getAllTools: () => [],
    on: (key: string, fn: (event: unknown) => void) => hooks.set(key, fn),
  });
  const toolName = "ramulus_live_point";
  const event = {
    messageType: "user",
    images: [{ type: "image", data: state === "wrong-image" ? "other" : "window" }],
    systemPromptOptions: { selectedTools: [] },
  };
  hooks.get("before_agent_start")!(event);
  if (state === "wrong-image") {
    expect(event.systemPromptOptions.selectedTools).not.toContain(toolName);
    return;
  }
  expect(event.systemPromptOptions.selectedTools).toContain(toolName);
  const queued = state.startsWith("queue");
  const args = { targets: queued ? ["A", "B", "C", "D", "E", "F"] : ["Left", "Right", "Title"] };
  const call = { id, name: toolName, arguments: args, type: "toolCall" };
  h.update({ ...start, toolName });
  h.delta(JSON.stringify(args));
  h.update({ type: "toolcall_end", toolCall: call });
  h.bridge.accept({ type: "message_end", message: { ...message, content: [message.content[0], call] } });
  h.bridge.accept({ type: "tool_execution_start", toolCallId: id, toolName, args });
  expect(h.prepare).not.toHaveBeenCalled();
  expect(mod.writes).toEqual([]);
  if (state === "denied") {
    h.bridge.close();
    hooks.get("agent_settled")!(undefined);
    expect(mod.writes).toEqual([]);
    return;
  }
  const moved = {
    sessionId: "session",
    view: "unchanged",
    controller: "agent",
    previousFrameSeq: 3,
    frame: { frameSeq: 4, geometryEpoch: 1 },
    events: [{ kind: "input.pointer_move", by: "agent", result: "sent" }],
  };
  const defer = (change: object, data = "window") =>
    h.bridge.motionMarker(JSON.stringify({ ...moved, ...change }), data);
  expect(defer({})).toBe("defer");
  expect(defer({}, "other")).toBeUndefined();
  for (const change of [
    { controller: "human" },
    { skipped: 1 },
    { liveGesture: true },
    { events: [{ by: "human" }] },
    { controlsChanged: true },
    { frame: { geometryEpoch: 2 } },
    { view: "changed" },
    { previousFrameSeq: 1 },
    { frame: { frameSeq: 3, geometryEpoch: 1 } },
    { events: [{ ...moved.events[0], count: 9 }] },
    { events: [{ ...moved.events[0], count: 0 }] },
    { events: [{ ...moved.events[0], result: "unknown" }] },
  ])
    expect(defer(change)).toBeUndefined();
  const model = { id: "selected", provider: "pi", input: ["image"] };
  function gate() {
    let resolve!: () => void;
    const promise = new Promise<void>((release) => {
      resolve = release;
    });
    return { promise, resolve };
  }
  const { promise: rest, resolve: resume } = gate();
  const second = gate();
  const more = gate();
  const final = gate();
  const consumed = gate();
  const locating = gate();
  const positions = Array.from({ length: 6 }, (_, i) => `${JSON.stringify([(i + 1) / 10, 0.5])}\n`);
  const prefix =
    state === "invalid-prefix" ? '{"kind":"click"}\n' : state === "unbound-compact" ? "200,500\n" : "[0.2,0.5]\n";
  const tail =
    state === "incomplete" ? "[0.8,0.5]" : state === "malformed" ? "null\n[0.2,0.3]" : "[0.8,0.5]\n[0.2,0.3]";
  const streamSimple = vi.fn(() => ({
    async *[Symbol.asyncIterator]() {
      if (queued) {
        let text = "";
        const delta = (data: string) => {
          text += data;
          return {
            type: "text_delta",
            contentIndex: 0,
            delta: data,
            partial: {
              model: model.id,
              provider: model.provider,
              content: [{ type: "text", text }],
            },
          };
        };
        yield delta(positions[0]! + positions[1]!.slice(0, -1));
        await rest;
        yield delta("\n");
        second.resolve();
        await more.promise;
        const batch = delta(positions.slice(2).join(""));
        if (state === "queue-route") batch.partial.provider = "other";
        if (state === "queue-rewrite") batch.partial.content[0]!.text = "changed";
        if (state === "queue-extra") yield delta("[0,0]\n");
        if (state === "queue-bad") yield delta("null\n");
        yield batch;
        consumed.resolve();
        await final.promise;
        return;
      }
      if (state === "stream" || state === "locator-cancel") await locating.promise;
      yield { type: "text_delta", contentIndex: 0, delta: prefix.slice(0, 3) };
      expect(mod.writes).toHaveLength(0);
      yield { type: "text_delta", contentIndex: 0, delta: prefix.slice(3) };
      await rest;
      if (state === "tool") yield { type: "toolcall_start", contentIndex: 1 };
      yield { type: "text_delta", contentIndex: state === "multi-block" ? 1 : 0, delta: tail };
    },
    async result() {
      return {
        usage: { input: 3, output: 4 },
        model: state === "route" ? "substitute" : model.id,
        provider: model.provider,
        stopReason: state === "queue-failed-final" ? "error" : "stop",
        content: [
          { type: "text", text: queued ? positions.join("") : (state === "changed" ? "[0.9,0.1]\n" : prefix) + tail },
        ],
      };
    },
  }));
  const point = registerTool.mock.calls.find(([entry]) => entry.name === toolName)![0];
  const acknowledge = vi.fn((partialResult) => {
    h.bridge.accept({ type: "tool_execution_update", toolCallId: id, partialResult });
  });
  const controller = new AbortController();
  expect(mod.clients).toHaveLength(1);
  const run = point.execute(id, args, controller.signal, acknowledge, {
    model,
    modelRegistry: { streamSimple },
  });
  await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
  expect(streamSimple).toHaveBeenCalledWith(
    model,
    expect.objectContaining({ tools: [], systemPrompt: expect.stringContaining("JSON pair") }),
    expect.objectContaining({ maxRetries: 0 }),
  );
  if (state === "stream" || state === "locator-cancel") {
    expect(mod.clients).toEqual([
      { used: false, killed: false },
      { used: false, killed: false },
    ]);
    expect(mod.writes).toHaveLength(0);
    if (state === "locator-cancel") {
      controller.abort();
      locating.resolve();
      await expect(run).rejects.toMatchObject({ name: "AbortError" });
      hooks.get("agent_settled")!(undefined);
      expect(mod.clients).toEqual([
        { used: false, killed: true },
        { used: false, killed: true },
      ]);
      expect(mod.writes).toHaveLength(0);
      return;
    }
    locating.resolve();
    await vi.waitFor(() => expect(mod.writes).toHaveLength(1));
  }
  if (queued) {
    expect(mod.writes.map((r: { planId: string }) => r.planId)).toEqual(["plan-first"]);
    // The locator has not sealed its second line. A third process may
    // start, but both idle clients must still have empty stdin.
    expect(mod.clients.map((c: { used: boolean }) => c.used)).toEqual([true, false, false]);
    mod.done();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mod.writes).toHaveLength(1);
    resume();
    await second.promise;
    expect(mod.writes[1]).toEqual({
      ...h.plan.request,
      planId: "plan-from-2",
      steps: [{ kind: "pointer_move", nx: 0.2, ny: 0.5 }],
    });
    if (state === "queue-replaced") h.bridge.close();
    if (state === "queue-steer") hooks.get("input")!({ source: "rpc", text: "stop" });
    if (state === "queue-expired") mod.budget.abort();
    more.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mod.writes).toHaveLength(2);
    mod.done(state.slice(6));
    if (state === "queue" || state === "queue-failed-final") {
      await consumed.promise;
      await vi.waitFor(() => expect(mod.writes).toHaveLength(3));
      expect(mod.clients.slice(0, 3).every((c: { used: boolean }) => c.used)).toBe(true);
      expect(mod.clients.length - mod.writes.length).toBeLessThanOrEqual(2);
      expect(mod.writes[2]).toEqual({
        ...h.plan.request,
        planId: "plan-from-3",
        steps: [0.3, 0.4, 0.5].map((nx) => ({ kind: "pointer_move", nx, ny: 0.5 })),
      });
      mod.done();
      await new Promise((resolve) => setImmediate(resolve));
      expect(mod.writes).toHaveLength(3);
      final.resolve();
      if (state === "queue") {
        await vi.waitFor(() => expect(mod.writes).toHaveLength(4));
        expect(mod.writes[3]).toEqual({
          ...h.plan.request,
          planId: "plan-remaining",
          steps: [{ kind: "pointer_move", nx: 0.6, ny: 0.5 }],
        });
        mod.done();
        expect((await run).details).toMatchObject({ completedSteps: 6, verificationPending: true });
      } else {
        expect((await run).details).toMatchObject({ completedSteps: 5, stopped: "live_location_unverified" });
        expect(mod.writes).toHaveLength(3);
      }
    } else {
      final.resolve();
      const details = (await run).details;
      expect(details.stopped).toBeTruthy();
      expect(details.completedSteps).toBe(["queue-unknown", "queue-stopped", "queue-steer"].includes(state) ? 1 : 2);
      expect(mod.writes).toHaveLength(2);
      hooks.get("agent_settled")!(undefined);
      expect(mod.clients.slice(2).every((c: { killed: boolean }) => c.killed)).toBe(true);
    }
    return;
  }
  if (state === "invalid-prefix" || state === "unbound-compact") {
    resume();
    expect((await run).details.completedSteps).toBe(0);
    expect(mod.writes).toHaveLength(0);
    return;
  }
  expect(mod.writes).toEqual([
    { ...h.plan.request, planId: "plan-first", steps: [{ kind: "pointer_move", nx: 0.2, ny: 0.5 }] },
  ]);
  if (state === "replaced") h.bridge.close();
  if (state === "expiry") mod.budget.abort();
  if (state === "steer") hooks.get("input")!({ source: "rpc", text: "stop" });
  resume();
  await Promise.resolve();
  expect(mod.writes).toHaveLength(1);
  mod.done(state);
  if (state === "stream" || state.startsWith("motion")) {
    await vi.waitFor(() => expect(mod.writes).toHaveLength(2));
    expect(mod.writes[1]).toEqual({
      ...h.plan.request,
      planId: "plan-remaining",
      steps: [
        { kind: "pointer_move", nx: 0.8, ny: 0.5 },
        { kind: "pointer_move", nx: 0.2, ny: 0.3 },
      ],
    });
    if (state === "stream") {
      expect(mod.clients).toEqual([
        { used: true, killed: false },
        { used: true, killed: false },
      ]);
    }
    if (state.startsWith("motion")) {
      const events = [
        { ...moved.events[0], count: 2, at: [0.8, 0.5] },
        { ...moved.events[0], at: [0.2, state === "motion-mismatch" ? 0.8 : 0.3] },
      ];
      const marker = defer({ events })!;
      expect(marker).toContain(" motion ");
      if (state !== "motion-early") {
        mod.done();
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (state === "motion-replaced") h.bridge.close();
      if (state === "motion-steer") {
        const steer = hooks.get("input")!({ source: "rpc", streamingBehavior: "steer", text: "stop" });
        expect(steer).toBeUndefined();
        expect((await run).content).toHaveLength(1);
        expect(acknowledge).not.toHaveBeenCalled();
        return;
      }
      const input = hooks.get("input")!({
        source: "rpc",
        streamingBehavior: "steer",
        images: event.images,
        text: `${marker}\n${JSON.stringify({ ...moved, events })}`,
      });
      if (state === "motion-early") mod.done();
      const response = await run;
      if (state === "motion-mismatch" || state === "motion-replaced") {
        expect(input).toBeUndefined();
        expect(acknowledge).not.toHaveBeenCalled();
        expect(response.content).toHaveLength(1);
      } else {
        expect(input).toEqual({ action: "handled" });
        expect(acknowledge).toHaveBeenCalledOnce();
        expect(h.bridge.consumed(marker)).toBe(true);
        expect(h.bridge.consumed(marker)).toBe(false);
        expect(response.content[2]).toEqual(event.images[0]);
        expect(response.details).toMatchObject({ completedSteps: 3, verificationPending: true });
      }
      return;
    }
    mod.done();
  }
  const response = await run;
  if (state === "stream")
    expect(response.details).toMatchObject({
      completedSteps: 3,
      verificationPending: true,
      ramulusLiveUsage: { input: 3, output: 4 },
    });
  else {
    expect(mod.writes).toHaveLength(1);
    expect(response.details.stopped).toBeTruthy();
    if (state === "expiry")
      expect(response.details).toMatchObject({
        completedSteps: 1,
        stopped: "live_location_timeout",
        verificationPending: true,
      });
    if (state === "unknown")
      expect(response.details).toMatchObject({ stopped: "input_unknown", verificationPending: true });
    if (state === "stopped") expect(response.details.stopped).toBe("stale_frame_nack");
  }
  expect(JSON.stringify(response)).not.toContain("window");
});

it.each(["missing", "changed", "multiple", "non-user"])(
  "a bound Pi list without its exact picture has no Live fallback (%s)",
  async (state) => {
    const data = "window";
    const digest = createHash("sha256").update(data).digest("hex");
    const h = harness(steps, digest, undefined, { viewDigest: "view", indices: [0, 1] });
    const { mod, hooks } = await lookahead(h);
    const image = { type: "image", mimeType: "image/png", data: state === "changed" ? "other" : data };
    const options = { selectedTools: ["read", name] };
    hooks.get("before_agent_start")!({
      messageType: state === "non-user" ? "assistant" : "user",
      images: state === "missing" ? [] : state === "multiple" ? [image, image] : [image],
      systemPromptOptions: options,
    });
    expect(options.selectedTools).toEqual(["read"]);
    expect(mod.readers).toHaveLength(0);
    h.update(start);
    h.delta(JSON.stringify(params));
    h.finish();
    expect(h.prepare).not.toHaveBeenCalled();
    expect(existsSync(h.file)).toBe(false);
    expect(mod.written).toBeUndefined();
    h.bridge.close();
  },
);

it.each([
  "unchanged",
  "identical controls",
  "different controls",
  "other session",
  "other window",
  "other run",
  "other frame",
  "geometry",
  "display",
  "changed",
  "image",
  "extra",
  "malformed",
  "newer",
])("only shares an identical protected picture with the preceding Pi instruction (%s)", async (state) => {
  const image = { type: "image", data: "window", mimeType: "image/png" };
  const digest = (s: string) => createHash("sha256").update(s).digest("hex");
  const shared = { sessionId: "session", liveRunId: "run", targetId: "target", surface: "window", mode: "act" };
  const current = JSON.stringify({
    ...shared,
    previousFrameSeq: 2,
    view: state === "changed" ? "changed" : "unchanged",
    frame: { frameSeq: 3, geometryEpoch: 1 },
    controls: {
      items: ["Left", "Right"].map((name, i) => ({
        name,
        role: "button",
        enabled: true,
        center: [0.2 + 0.6 * i, 0.5],
      })),
    },
  });
  const previous = JSON.stringify({
    ...shared,
    ...(state === "other session" && { sessionId: "different" }),
    ...(state === "identical controls" && { controls: JSON.parse(current).controls }),
    ...(state === "different controls" && { controls: { items: [] } }),
    ...(state === "other window" && { targetId: "different" }),
    ...(state === "other run" && { liveRunId: "different" }),
    frame: {
      frameSeq: state === "other frame" ? 1 : 2,
      geometryEpoch: state === "geometry" ? 2 : 1,
      ...(state === "display" && { displayId: 4 }),
    },
  });
  const h = harness(steps, digest(image.data), undefined, { viewDigest: digest(current), indices: [0, 1] });
  const { hooks } = await lookahead(h);
  const options = { selectedTools: ["read", "other", name] };
  hooks.get("before_agent_start")!({ messageType: "user", images: [image], systemPromptOptions: options });
  expect(options.selectedTools).toEqual(["read", "other", "ramulus_live_point"]);
  const picture = { type: "input_image", image_url: "data:image/png;base64,window" };
  const text = {
    type: "input_text",
    text: `Keep this instruction.\n${state === "malformed" ? previous.slice(0, -1) : previous}`,
  };
  const old = { ...picture, image_url: state === "image" ? "data:image/png;base64,other" : picture.image_url };
  const middle = { role: state === "newer" ? "user" : "assistant", content: "context" };
  const payload = {
    tools: [{ name: "ramulus_live_point" }, { name: "read" }],
    input: [
      { role: "user", content: [text, old, ...(state === "extra" ? [picture] : [])] },
      middle,
      { role: "user", content: [{ type: "input_text", text: current }, picture] },
    ],
  };
  const before = structuredClone(payload);
  const ctx = {
    model: { id: "selected", provider: "pi", input: ["image"] },
    modelRegistry: {
      streamSimple: vi.fn(() => {
        throw new Error("no network");
      }),
    },
  };
  const result = hooks.get("before_provider_request")!({ payload }, ctx);
  expect(payload).toEqual(before);
  if (state === "identical controls") {
    const projected = (result as typeof payload).input[0]?.content;
    expect(JSON.stringify(projected)).toContain("Keep this instruction.");
    expect(JSON.stringify(projected)).toContain("Left");
    expect(JSON.stringify(projected)).not.toContain("center");
    expect(text.text).toContain("center");
  } else expect(result).toHaveProperty("input.0.content.0", text);
  expect(result).toHaveProperty(
    "input.0.content.1",
    state === "unchanged" || state === "identical controls" ? expect.objectContaining({ type: "input_text" }) : old,
  );
  expect(result).toHaveProperty("input.1", middle);
  expect(result).toHaveProperty("input.2.content.1", picture);
  expect(result).toHaveProperty("tools", payload.tools);
  hooks.get("agent_settled")!({});
  h.bridge.accept({ type: "message_update", assistantMessageEvent: start });
  expect(h.prepare).not.toHaveBeenCalled();
  h.bridge.close();
});

it.each([
  "complete",
  "cells-complete",
  "cells-ahead",
  "cells-catch-up",
  "cells-revised",
  "cells-changed",
  "cells-wrong-order",
  "cells-repeated",
  "cells-duplicate-key",
  "cells-extra",
  "cells-incomplete",
  "cells-pending",
  "cells-stale",
  "cells-unknown",
  "cells-conflict",
  "cells-denied",
  "start-stream",
  "start-conflict",
  "start-reordered",
  "start-duplicate",
  "start-malformed",
  "start-mixed",
  "start-pending",
  "wrong-row",
  "wrong-column",
  "wrong-label",
  "repeated-cell",
  "revised",
  "gap",
  "irregular",
  "extra",
  "long-labels",
  "collision",
])("checks a complete grid against the protected centers without disclosing the mapping (%s)", async (state) => {
  const toolName = "ramulus_live_point";
  const image = { type: "image", data: "window", mimeType: "image/png" };
  const digest = (s: string) => createHash("sha256").update(s).digest("hex");
  const right = state === "gap" ? 0.35 : 0.7;
  const items = [
    { name: state === "long-labels" ? "按钮".repeat(23) : "左上", center: [0.3, 0.25] },
    { name: "West", center: [0.3, 0.75] },
    { name: "East", center: [right, 0.25] },
    { name: "Bottom right", center: [state === "collision" ? 0.3 : right, state === "irregular" ? 0.73 : 0.75] },
  ].map((item) => ({ ...item, role: "button", enabled: true }));
  if (state === "extra") items.push({ name: "Center", center: [0.5, 0.5], role: "button", enabled: true });
  const long = state.startsWith("start-");
  if (long) {
    items.push(
      { name: "Top", center: [0.5, 0.25], role: "button", enabled: true },
      { name: "Bottom", center: [0.5, 0.75], role: "button", enabled: true },
    );
  }
  const indices = long ? [3, 0, 2, 1, 4, 5] : [3, 0, 2, 1];
  const targets = indices.map((i) => items[i]!.name);
  const view = JSON.stringify({
    sessionId: "session",
    liveRunId: "run",
    targetId: "target",
    mode: "act",
    frame: { frameSeq: 3, geometryEpoch: 1 },
    controls: { items },
  });
  const h = harness(steps, digest(image.data), undefined, { viewDigest: digest(view), indices });
  const { mod, hooks, registerTool } = await lookahead(h);
  hooks.get("before_agent_start")!({
    messageType: "user",
    images: [image],
    systemPromptOptions: { selectedTools: [] },
  });
  const point = registerTool.mock.calls.find(([entry]) => entry.name === toolName)![0];
  const nested = state === "start-conflict";
  const key = state === "start-pending" ? "input_schema" : "parameters";
  const declaration = { name: toolName, [key]: point.parameters, strict: false };
  const other = { name: "other", parameters: point.parameters };
  const payload = {
    tools: [nested ? { type: "function", function: declaration } : declaration, other],
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: view },
          { type: "input_image", image_url: "data:image/png;base64,window" },
        ],
      },
    ],
  };
  const first = { "wrong-row": "1,2 Bottom right", "wrong-column": "2,1 Bottom right", "wrong-label": "2,2 East" }[
    state
  ];
  const compact = state.startsWith("cells-");
  let resume!: () => void;
  const waiting = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let pending = false;
  const raw = [
    first ?? (long ? "2,3 Bottom right" : state === "cells-conflict" ? "1,2 Bottom right" : "2,2 Bottom right"),
    state === "repeated-cell" ? "2,2 左上" : "1,1 左上",
    long ? (state === "start-conflict" ? "1,1 East" : "1,3 East") : "1,2 East",
    "2,1 West",
    ...(long ? ["1,2 Top", "2,2 Bottom"] : []),
  ].join("\r\n");
  const model = { id: "selected", provider: "pi", input: ["image"] };
  const streamSimple = vi.fn((_model: object, _context: { systemPrompt: string; messages: object[] }) => ({
    async *[Symbol.asyncIterator]() {
      if (long || (compact && state !== "cells-complete")) await waiting;
      for (const delta of [raw.slice(0, 5), raw.slice(5)]) yield { type: "text_delta", contentIndex: 0, delta };
    },
    async result() {
      return {
        model: model.id,
        provider: model.provider,
        usage: { input: 2, output: 4 },
        stopReason: "stop",
        content: [{ type: "text", text: state.endsWith("revised") ? `${raw} ` : raw }],
      };
    },
  }));
  const ctx = { model, modelRegistry: { streamSimple }, hasPendingMessages: () => pending };
  const outbound = hooks.get("before_provider_request")!({ payload }, ctx);
  const prompt = streamSimple.mock.calls[0]![1];
  if (["gap", "irregular", "extra", "long-labels", "collision"].includes(state)) {
    expect(prompt.systemPrompt).toContain("X,Y line");
    expect(outbound).toHaveProperty("tools", payload.tools);
    hooks.get("agent_settled")!({});
    h.bridge.close();
    return;
  }
  expect(prompt.systemPrompt).toContain(long ? "2 rows and 3 columns" : "2 rows and 2 columns");
  expect(prompt.messages).toEqual([
    expect.objectContaining({ content: [{ type: "text", text: JSON.stringify(targets) }, image] }),
  ]);
  expect(JSON.stringify(prompt)).not.toContain("2,2 Bottom right");
  const field = long ? "startCell" : "cells";
  const fn = nested ? "tools.0.function" : "tools.0";
  expect(outbound).toHaveProperty(`${fn}.${key}`, {
    type: "object",
    additionalProperties: false,
    required: [field],
    properties: {
      [field]: {
        ...point.parameters.properties[field],
        ...(long && { enum: ["11", "12", "13", "21", "22", "23"] }),
      },
    },
  });
  expect(outbound).toHaveProperty(`${fn}.strict`, false);
  expect(outbound).toHaveProperty("tools.1", other);
  expect(point.parameters.properties).toHaveProperty("targets");
  expect(point.parameters.properties.startCell).not.toHaveProperty("enum");
  expect(JSON.stringify(outbound)).toContain(long ? "use only startCell" : "use only cells");
  expect(JSON.stringify(outbound)).not.toContain("23 11 13 21 12 22");
  expect(JSON.stringify(outbound)).not.toContain("22 11 12 21");
  // Other tool descriptions can mention a center. The protected values
  // belong only to the original user projection.
  expect(outbound).toHaveProperty("input.0.content.0.text", expect.not.stringContaining("center"));
  expect(payload).toHaveProperty("input.0.content.0.text", expect.stringContaining('"center":['));
  if (state === "complete" || state === "cells-complete")
    await vi.waitFor(() => expect(existsSync(`${h.file}.usage`)).toBe(true));
  const cells =
    state === "cells-changed" || state === "cells-wrong-order"
      ? "22 11 21 12"
      : state === "cells-repeated"
        ? "22 11 12 12"
        : state === "cells-incomplete"
          ? "22 11 12"
          : "22 11 12 21";
  const args = long
    ? {
        startCell: state === "start-reordered" ? "22" : state === "start-malformed" ? "23 11" : "23",
        ...(state === "start-mixed" ? { cells } : {}),
      }
    : compact
      ? { cells, ...(state === "cells-extra" ? { targets } : {}) }
      : { targets };
  const call = { type: "toolCall", name: toolName, id, arguments: args };
  h.update({ ...start, toolName });
  h.delta(
    state === "start-duplicate"
      ? '{"startCell":"11","startCell":"23"}'
      : state === "cells-duplicate-key"
        ? '{"cells":"11 12 21 22","cells":"22 11 12 21"}'
        : JSON.stringify(args),
  );
  h.update({ type: "toolcall_end", toolCall: call });
  h.bridge.accept({ type: "message_end", message: { ...message, content: [message.content[0], call] } });
  h.bridge.accept({ type: "tool_execution_start", toolCallId: id, toolName, args });
  expect(mod.writes).toHaveLength(0);
  if (
    [
      "cells-denied",
      "cells-incomplete",
      "cells-duplicate-key",
      "cells-extra",
      "start-duplicate",
      "start-malformed",
      "start-mixed",
    ].includes(state)
  ) {
    expect(existsSync(h.file)).toBe(state === "cells-denied");
    hooks.get("agent_settled")!({});
    resume();
    h.bridge.close();
    return;
  }
  const approved = state === "cells-changed" ? { cells: "22 11 12 21" } : args;
  const run = point.execute(id, approved, new AbortController().signal, undefined, ctx);
  if (["cells-wrong-order", "cells-repeated", "cells-changed", "start-reordered"].includes(state)) {
    await expect(run).rejects.toThrow(/changed/);
    resume();
    expect(mod.writes).toHaveLength(0);
  } else if (state === "complete" || state === "cells-complete") {
    await vi.waitFor(() => expect(mod.writes).toHaveLength(1));
    expect(mod.written.steps).toEqual(
      indices.map((i) => ({
        kind: "pointer_move",
        nx: items[i]!.center[0],
        ny: items[i]!.center[1],
      })),
    );
    const results = targets.map(() => ({ kind: "pointer_move", status: "sent" }));
    mod.readers.shift()(
      `${JSON.stringify({ ok: true, schemaVersion: 1, command: "computer live plan", data: { completedSteps: 4, verificationPending: true, results } })}\n`,
    );
    const result = await run;
    expect(result.details.completedSteps).toBe(4);
    expect(result.details.ramulusLiveGridLeads).toEqual(compact ? [] : undefined);
  } else if (compact || long) {
    const reply = (count = 1, stopped?: string) => {
      const results = Array.from({ length: count }, () => ({ kind: "pointer_move", status: "sent" }));
      const data = { completedSteps: count, verificationPending: true, results, stopped };
      const stdout = `${JSON.stringify({ ok: true, schemaVersion: 1, command: "computer live plan", data })}\n`;
      mod.readers.shift()(stdout);
      if (stopped) mod.exit(null, stdout);
    };
    await vi.waitFor(() => expect(mod.writes).toHaveLength(1));
    expect(mod.written.steps).toEqual([{ kind: "pointer_move", nx: 0.7, ny: 0.75 }]);
    if (long) {
      reply();
      await new Promise((resolve) => setImmediate(resolve));
      expect(mod.writes).toHaveLength(1);
      pending = state === "start-pending";
      resume();
      if (state === "start-stream") {
        await vi.waitFor(() => expect(mod.writes).toHaveLength(2));
        expect(mod.written.steps).toEqual(
          indices.slice(1).map((i) => ({
            kind: "pointer_move",
            nx: items[i]!.center[0],
            ny: items[i]!.center[1],
          })),
        );
        reply(5);
        expect((await run).details).toMatchObject({ completedSteps: 6, ramulusLiveOpeningPoint: true });
      } else {
        expect((await run).details).toMatchObject({
          completedSteps: 1,
          stopped: pending ? "cancelled" : "live_location_unverified",
        });
        expect(mod.writes).toHaveLength(1);
      }
    } else if (state === "cells-ahead" || state === "cells-revised") {
      reply();
      await vi.waitFor(() => expect(mod.writes).toHaveLength(2));
      reply();
      await vi.waitFor(() => expect(mod.writes).toHaveLength(3));
      reply();
      await new Promise((resolve) => setImmediate(resolve));
      expect(mod.writes).toHaveLength(3);
      resume();
      if (state === "cells-ahead") {
        await vi.waitFor(() => expect(mod.writes).toHaveLength(4));
        expect(mod.writes.map((r: { steps: object[] }) => r.steps)).toEqual(
          indices.map((i) => [{ kind: "pointer_move", nx: items[i]!.center[0], ny: items[i]!.center[1] }]),
        );
        reply();
        expect((await run).details).toMatchObject({ completedSteps: 4, ramulusLiveGridLeads: [1, 2, 3] });
      } else {
        expect((await run).details).toMatchObject({ completedSteps: 3, stopped: "live_location_unverified" });
        expect(mod.writes).toHaveLength(3);
      }
    } else if (state === "cells-catch-up") {
      resume();
      await vi.waitFor(() => expect(existsSync(`${h.file}.usage`)).toBe(true));
      expect(mod.writes).toHaveLength(1);
      reply();
      await vi.waitFor(() => expect(mod.writes).toHaveLength(2));
      expect(mod.written.steps).toHaveLength(3);
      reply(3);
      expect((await run).details).toMatchObject({ completedSteps: 4, ramulusLiveGridLeads: [1] });
    } else {
      if (state === "cells-pending") pending = true;
      if (state === "cells-conflict") {
        resume();
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (state === "cells-unknown") mod.exit(new Error("lost"));
      else if (state === "cells-stale") reply(0, "stale_frame_nack");
      else reply();
      resume();
      const stopped = {
        "cells-conflict": "live_location_unverified",
        "cells-unknown": "input_unknown",
        "cells-stale": "stale_frame_nack",
        "cells-pending": "cancelled",
      }[state];
      expect((await run).details.stopped).toBe(stopped);
      expect(mod.writes).toHaveLength(1);
    }
  } else {
    expect((await run).details).toMatchObject({ stopped: "live_location_unverified", completedSteps: 0 });
    expect(mod.writes).toHaveLength(0);
  }
  h.bridge.close();
});

it.each([
  "ready",
  "verified",
  "denied",
  "planner-first",
  "receipt-first",
  "locator-first",
  "locator-conflict",
  "cancel-suffix",
  "planner-conflict",
  "planner-imprecise",
  "planner-malformed",
  "planner-replaced",
  "planner-extended",
  "duplicate-key",
  "wrong-image",
  "wrong-view",
  "wrong-tool",
  "duplicate",
  "disabled",
  "wrong-sequence",
  "wrong-route",
  "wrong-epoch",
  "steer",
  "wrong-center",
  "nearer-button",
  "equal-centers",
  "leading-zero",
  "extra-field",
  "fraction",
  "out-of-range",
  "old-format",
  "changed-final",
])("anticipates only a bound, explicitly ordered pointing request (%s)", async (state) => {
  const toolName = "ramulus_live_point";
  const image = { type: "image", data: "window", mimeType: "image/png" };
  const digest = (s: string) => createHash("sha256").update(s).digest("hex");
  const items = [
    { role: "button", name: "Left", enabled: true, center: [0.2, 0.5] },
    { role: "button", name: "Right", enabled: state !== "disabled", center: [0.8, 0.5] },
  ];
  if (state === "duplicate") items.push(items[0]!);
  if (state === "nearer-button" || state === "equal-centers")
    items.push({
      role: "button",
      name: "Other",
      enabled: true,
      center: [state === "nearer-button" ? 0.798 : 0.8, 0.5],
    });
  const view = JSON.stringify({
    sessionId: "session",
    liveRunId: "run",
    targetId: "target",
    mode: "act",
    frame: { frameSeq: 3, geometryEpoch: state === "wrong-epoch" ? 2 : 1 },
    controls: { items },
  });
  const h = harness(steps, digest(image.data), undefined, { viewDigest: digest(view), indices: [1, 0] });
  expect(readFileSync(h.stage, "utf8")).not.toContain("Right");
  const { mod, hooks, registerTool } = await lookahead(h);
  hooks.get("before_agent_start")!({
    messageType: "user",
    images: [image],
    systemPromptOptions: { selectedTools: [] },
  });
  const payload = {
    tools: [{ name: state === "wrong-tool" ? name : toolName }],
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: state === "wrong-view" ? `${view} ` : view },
          {
            type: "input_image",
            image_url: `data:image/png;base64,${state === "wrong-image" ? "foreign" : image.data}`,
          },
        ],
      },
    ],
  };
  const model = { id: "selected", provider: "pi", input: ["image"] };
  const invalid: Record<string, string> = {
    "wrong-center": "700,500",
    "leading-zero": "0798,500",
    "extra-field": "798,500,1",
    fraction: "798.5,500",
    "out-of-range": "1001,500",
    "old-format": "[0.8,0.5]",
  };
  const lead = ["planner-first", "receipt-first", "locator-conflict", "cancel-suffix"].includes(state);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const raw = `${invalid[state] ?? (state === "locator-conflict" ? "200,500" : "798,500")}\r\n201,499`;
  let confirm!: () => void;
  const final = new Promise<void>((resolve) => {
    confirm = resolve;
  });
  const streamSimple = vi.fn((_model: object, _context: object, _opts: { signal: AbortSignal }) => ({
    async *[Symbol.asyncIterator]() {
      if (lead || state === "planner-imprecise") await gate;
      yield { type: "text_delta", contentIndex: 0, delta: raw.slice(0, 4) };
      if (!lead) expect(mod.written).toBeUndefined();
      yield { type: "text_delta", contentIndex: 0, delta: raw.slice(4) };
      if (state === "ready") await final;
    },
    async result() {
      return {
        model: "selected",
        provider: "pi",
        stopReason: "stop",
        usage: { input: 2, output: 3 },
        content: [{ type: "text", text: state === "changed-final" ? raw.replace("798", "799") : raw }],
      };
    },
  }));
  const ctx = { model, modelRegistry: { streamSimple } };
  const request = hooks.get("before_provider_request")!;
  const outgoing = request({ payload }, ctx) as typeof payload;
  expect(request({ payload }, ctx)).toEqual(outgoing);
  if (["wrong-image", "wrong-view", "wrong-tool", "duplicate", "disabled"].includes(state)) {
    expect(outgoing).toBeUndefined();
    expect(request({ payload: { ...payload, tools: [{ name: toolName }] } }, ctx)).toBeUndefined();
    expect(streamSimple).not.toHaveBeenCalled();
    return;
  }
  expect(outgoing.input[0]?.content[0]?.text).toContain("Include first");
  expect(outgoing.input[0]?.content[0]?.text).not.toContain('"center"');
  expect(outgoing.input[0]?.content[1]).toEqual(payload.input[0]?.content[1]);
  expect(payload.input[0]?.content[0]?.text).toBe(view);
  const messages = request({ payload: { tools: payload.tools, messages: payload.input } }, ctx);
  expect(messages).toEqual({ tools: payload.tools, messages: outgoing.input });
  await Promise.resolve();
  expect(streamSimple).toHaveBeenCalledOnce();
  expect(streamSimple).toHaveBeenCalledWith(
    model,
    expect.objectContaining({
      tools: [],
      systemPrompt: expect.stringContaining("X,Y line"),
      messages: [expect.objectContaining({ content: [{ type: "text", text: '["Right","Left"]' }, image] })],
    }),
    expect.objectContaining({ maxRetries: 0 }),
  );
  expect(mod.written).toBeUndefined();
  const planning = hooks.get("message_update")!;
  const event = { message: { role: "assistant" }, assistantMessageEvent: { ...start, toolName } };
  planning({ ...event, parentToolCallId: "nested" }, ctx);
  planning({ ...event, assistantMessageEvent: start }, ctx);
  planning(event, { ...ctx, model: { ...model, id: "substitute" } });
  planning(event, { ...ctx, hasPendingMessages: () => true });
  expect(mod.readers).toHaveLength(1);
  const verified = state === "verified" || state === "locator-first";
  if (verified) await vi.waitFor(() => expect(existsSync(`${h.file}.usage`)).toBe(true));
  planning(event, ctx);
  planning(event, ctx);
  expect(mod.readers).toHaveLength(verified ? 1 : 2);
  expect(mod.written).toBeUndefined();
  if (state === "denied") {
    await vi.waitFor(() => expect(existsSync(`${h.file}.usage`)).toBe(true));
    hooks.get("agent_settled")!({});
    expect(mod.closed).toHaveLength(2);
    expect(mod.written).toBeUndefined();
    expect(streamSimple.mock.calls[0]![2].signal.aborted).toBe(true);
    h.bridge.close();
    expect(h.usage).toHaveBeenCalledOnce();
    return;
  }
  const first =
    {
      "planner-conflict": "20%,50%",
      "planner-imprecise": "71%,50%",
      "planner-malformed": "080%,50%",
    }[state] ?? "79%,51%";
  const args = {
    targets: state === "wrong-sequence" ? ["Left", "Right"] : ["Right", "Left"],
    ...(lead || state.startsWith("planner-") || ["locator-first", "duplicate-key", "steer"].includes(state)
      ? { first }
      : {}),
  };
  const call = { type: "toolCall", name: toolName, id, arguments: args };
  h.update({ ...start, toolName });
  h.delta(state === "duplicate-key" ? JSON.stringify(args).replace("{", '{"first":"20%,50%",') : JSON.stringify(args));
  h.update({ type: "toolcall_end", toolCall: call });
  h.bridge.accept({ type: "message_end", message: { ...message, content: [message.content[0], call] } });
  if (state === "duplicate-key") {
    expect(existsSync(h.file)).toBe(false);
    expect(mod.writes).toEqual([]);
    return;
  }
  h.bridge.accept({ type: "tool_execution_start", toolCallId: id, toolName, args });
  expect(mod.written).toBeUndefined();
  if (state === "steer") hooks.get("input")!({ source: "rpc", text: "stop" });
  if (state === "wrong-route") model.id = "other";
  const point = registerTool.mock.calls.find(([entry]) => entry.name === toolName)![0];
  const signal = new AbortController();
  if (state === "planner-replaced") args.first = "80%,50%";
  if (state === "planner-extended") Object.assign(args, { extra: true });
  const checking = vi.fn(() => false);
  const run = point.execute(id, args, signal.signal, vi.fn(), { ...ctx, hasPendingMessages: checking });
  if (state === "ready" || verified || lead || state === "planner-imprecise") {
    const reply = (count = 1) =>
      mod.readers.shift()(
        `${JSON.stringify({
          ok: true,
          schemaVersion: 1,
          command: "computer live plan",
          data: {
            completedSteps: count,
            verificationPending: true,
            results: Array.from({ length: count }, () => ({ kind: "pointer_move", status: "sent" })),
          },
        })}\n`,
      );
    if (state === "planner-imprecise") {
      await vi.waitFor(() => expect(checking).toHaveBeenCalled());
      expect(mod.writes).toHaveLength(0);
      release();
    }
    await vi.waitFor(() => expect(mod.written?.planId).toBe("plan-first"));
    if (verified) {
      expect(mod.written.steps).toEqual([
        { kind: "pointer_move", nx: 0.8, ny: 0.5 },
        { kind: "pointer_move", nx: 0.2, ny: 0.5 },
      ]);
      expect(mod.readers).toHaveLength(1);
      reply(2);
    } else {
      expect(mod.written.steps).toEqual([{ kind: "pointer_move", nx: 0.8, ny: 0.5 }]);
      expect(mod.readers).toHaveLength(2);
      if (state === "receipt-first") reply();
      if (lead) {
        expect(mod.writes).toHaveLength(1);
        expect(existsSync(`${h.file}.usage`)).toBe(false);
        release();
        if (state === "cancel-suffix") {
          const ended = expect(run).rejects.toThrow();
          signal.abort();
          await ended;
          expect(mod.writes).toHaveLength(1);
          return;
        }
        if (state !== "locator-conflict") await vi.waitFor(() => expect(existsSync(`${h.file}.usage`)).toBe(true));
        if (state !== "receipt-first") expect(mod.writes).toHaveLength(1);
      } else confirm();
      if (state !== "receipt-first") reply();
      if (state === "locator-conflict") {
        expect((await run).details).toMatchObject({
          completedSteps: 1,
          ramulusLiveOpeningPoint: true,
          stopped: "live_location_unverified",
        });
        expect(mod.writes).toHaveLength(1);
        return;
      }
      await vi.waitFor(() => expect(mod.written.planId).toBe("plan-remaining"));
      expect(mod.written.steps[0].nx).toBe(0.2);
      reply();
    }
    const result = await run;
    expect(result.details.ramulusLiveOpeningPoint).toBe(lead || undefined);
    expect(mod.writes.flatMap((p: { steps: object[] }) => p.steps)).toEqual([
      { kind: "pointer_move", nx: 0.8, ny: 0.5 },
      { kind: "pointer_move", nx: 0.2, ny: 0.5 },
    ]);
    expect(result.details.completedSteps).toBe(2);
    expect(result.details.ramulusLiveUsage).toBeUndefined();
    const report = { role: "toolResult", toolName, toolCallId: id };
    const context = hooks.get("context")!;
    const tools = [{ name: "bash" }];
    const next = (api = "openai-responses") => request({ payload: { tools } }, { model: { api } });
    context({ messages: [{ ...report, toolCallId: "other" }] });
    expect(next()).toBeUndefined();
    context({ messages: [report] });
    expect(next("anthropic-messages")).toBeUndefined();
    expect(next()).toEqual({ tools, tool_choice: "none" });
    const view = {
      role: "user",
      content: [{ type: "text", text: '[Live observation x]\n{"sessionId":"session"}' }, image],
    };
    context({ messages: [report, view] });
    expect(next("openai-completions")).toEqual({ tools, tool_choice: "none" });
    const summary = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] };
    context({ messages: [report, summary, view] });
    expect(next()).toEqual({ tools, tool_choice: "none" });
    context({ messages: [report, { ...summary, content: [{ type: "toolCall" }] }, view] });
    expect(next()).toBeUndefined();
    context({ messages: [report, { role: "user", content: [{ type: "text", text: "continue" }] }] });
    expect(next()).toBeUndefined();
    hooks.get("input")!({ source: "rpc", streamingBehavior: "steer", text: "stop" });
    context({ messages: [report] });
    expect(next()).toBeUndefined();
    h.bridge.close();
    expect(h.usage).toHaveBeenCalledOnce();
  } else {
    if (invalid[state] || ["nearer-button", "equal-centers", "changed-final"].includes(state))
      expect((await run).details).toMatchObject({ completedSteps: 0, stopped: "live_location_unverified" });
    else await expect(run).rejects.toThrow(/changed/);
    expect(mod.written).toBeUndefined();
  }
  expect(streamSimple).toHaveBeenCalledOnce();
});

it.each([
  "during",
  "after",
  "controls-late",
  "inactive",
  "inactive-moved",
  "discontinuous",
  "duplicate",
  "moved",
  "wrong-plan",
  "new-model",
  "foreign",
  "no-tool",
  "wrong-image",
  "missing-image",
  "wrong-view",
  "late-user",
  "cancelled",
  "steered",
  "human",
  "expired",
  "request-timeout",
  "slow-answer",
  "point-timeout",
  "mismatch",
  "overlap",
  "no-call",
  "no-plan",
  "before-steer",
  "prior-model",
  "stale-view",
])("binds a planning-time wait to a fresh view and approved input (%s)", async (state) => {
  const image = { type: "image", data: "window", mimeType: "image/png" };
  const control = { name: "Secret", role: "button", enabled: false, center: [0.3, 0.8] };
  const shared = { sessionId: "session", targetId: "target", mode: "act", controls: { items: [control] } };
  const view = JSON.stringify({ ...shared, frame: { frameSeq: 3, geometryEpoch: 1 } });
  const actions = {
    steps: [
      { kind: "click_control", name: "First", role: "button" },
      steps[0]!,
      state === "wrong-plan" ? { ...steps[1]!, name: "Other" } : steps[1]!,
    ],
  };
  const digest = (input: string) => createHash("sha256").update(input).digest("hex");
  const h = harness(actions.steps, digest(image.data), { index: 0, viewDigest: digest(view) });
  const { mod, hooks, registerTool } = await lookahead(h);
  hooks.get("before_agent_start")!({
    messageType: "user",
    images: [image],
    systemPromptOptions: { selectedTools: [] },
  });
  const payload = {
    tools: state === "no-tool" ? [] : [{ name }],
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: state === "wrong-view" ? `${view} ` : view },
          ...(state === "missing-image"
            ? []
            : [
                {
                  type: "input_image",
                  image_url: `data:image/png;base64,${state === "wrong-image" ? "elsewhere" : image.data}`,
                },
              ]),
        ],
      },
      ...(state === "late-user" ? [{ role: "assistant", content: [] }] : []),
    ],
  };
  const model = { id: "test", provider: "test", input: ["image"] };
  let resolve!: (answer: object) => void;
  const promise = new Promise<object>((yes) => {
    resolve = yes;
  });
  const streamSimple = vi.fn((_model: object, _context: object, _opts: { signal: AbortSignal }) => ({
    result: () => promise,
  }));
  const ctx = { model, modelRegistry: { streamSimple } };
  const modelBudget = new AbortController();
  const answerBudget = new AbortController();
  const timeout = AbortSignal.timeout;
  const timer = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation((ms) => (ms === 8000 ? modelBudget.signal : ms === 5000 ? answerBudget.signal : timeout(ms)));
  const request = hooks.get("before_provider_request")!;
  request({ payload }, ctx);
  request({ payload }, ctx);
  expect(mod.written).toBeUndefined();
  expect(readFileSync(h.stage, "utf8")).not.toMatch(/Secret|window/);
  expect(streamSimple).not.toHaveBeenCalled();
  const planning = hooks.get("message_update")!;
  const planStart = { message: { role: "assistant" }, assistantMessageEvent: start };
  planning({ ...planStart, parentToolCallId: "child" }, ctx);
  planning({ ...planStart, assistantMessageEvent: { ...start, toolName: "other" } }, ctx);
  expect(streamSimple).not.toHaveBeenCalled();
  if (state === "before-steer") hooks.get("input")!({ source: "rpc", text: "stop" });
  if (state === "prior-model") ctx.model = { ...model, id: "different" };
  if (state === "stale-view") h.bridge.close();
  if (state !== "no-plan") {
    planning(planStart, ctx);
    planning(planStart, ctx);
  }
  if (
    [
      "wrong-view",
      "wrong-image",
      "missing-image",
      "late-user",
      "no-tool",
      "before-steer",
      "prior-model",
      "stale-view",
      "no-plan",
    ].includes(state)
  ) {
    expect(streamSimple).not.toHaveBeenCalled();
    hooks.get("agent_settled")!({});
    h.bridge.close();
    return;
  }
  expect(streamSimple).toHaveBeenCalledOnce();
  const [selected, context, options] = streamSimple.mock.calls[0]!;
  expect(selected).toBe(model);
  expect(context).toMatchObject({
    tools: [],
    messages: [
      { role: "user", content: [{ type: "text", text: JSON.stringify({ role: "button", name: "Secret" }) }, image] },
    ],
  });
  expect(options).toMatchObject({ maxRetries: 0, disableContinuation: true, cacheRetention: "none" });
  const answer = async () => {
    resolve({
      model: state === "foreign" ? "other" : model.id,
      provider: model.provider,
      stopReason: "stop",
      usage: { input: 2, output: 1, cost: { total: 0.003 }, extra: "Secret" },
      content: [{ type: "text", text: state === "mismatch" ? '{"nx":0.1,"ny":0.5}' : '{"nx":0.3,"ny":0.8}' }],
    });
    await new Promise((resolve) => setImmediate(resolve));
  };
  if (state === "expired" || state === "request-timeout") {
    if (state === "request-timeout") modelBudget.abort();
    else hooks.get("agent_settled")!({});
    expect(options.signal.aborted).toBe(true);
    await answer();
    expect(existsSync(`${h.file}.usage`)).toBe(false);
    h.bridge.close();
    return;
  }
  if (!["overlap", "cancelled"].includes(state)) {
    await answer();
    expect(mod.written).toBeUndefined();
    expect(JSON.parse(readFileSync(`${h.file}.usage`, "utf8"))).toEqual({ input: 2, output: 1, cost: 0.003 });
    if (state === "slow-answer" || state === "point-timeout") {
      expect(timer).toHaveBeenCalledWith(8000);
      expect(timer).toHaveBeenCalledWith(5000);
      modelBudget.abort();
      if (state === "point-timeout") answerBudget.abort();
    }
  }
  if (state !== "no-call") {
    h.update(start);
    h.delta(JSON.stringify(actions));
    h.finish();
    const send = hooks.get("input")!;
    const signal = new AbortController();
    const update = vi.fn();
    const result = registerTool.mock.calls[0]![0].execute(id, actions, signal.signal, update, ctx);
    await vi.waitFor(() => expect(mod.written?.steps).toEqual(actions.steps));
    expect(update).not.toHaveBeenCalled();
    if (state === "cancelled") {
      const rejected = expect(result).rejects.toThrow();
      signal.abort();
      await rejected;
      expect(options.signal.aborted).toBe(true);
      await answer();
      expect(existsSync(`${h.file}.usage`)).toBe(false);
      h.bridge.close();
      return;
    }
    if (state === "steered") send({ source: "rpc", streamingBehavior: "steer", text: "stop" });
    if (state === "new-model") ctx.model = { ...model, id: "changed" };
    const observe = (receipt: boolean, changes: object) =>
      send({
        source: "rpc",
        streamingBehavior: "steer",
        images: [{ ...image, data: "next" }],
        text:
          h.bridge.marker(receipt, !receipt) +
          "\n" +
          JSON.stringify({
            ...shared,
            controller: "agent",
            ...changes,
          }),
      });
    const ready = () => update.mock.calls.map(([value]) => value.details).filter((d) => d.ramulusLiveTargetReady);
    if (state !== "after")
      observe(false, {
        duringInput: true,
        planInput: 1,
        activePlanInput: state.startsWith("inactive") ? undefined : 1,
        controls:
          state === "controls-late"
            ? undefined
            : {
                items:
                  state === "duplicate"
                    ? [control, control]
                    : state.endsWith("moved")
                      ? [{ ...control, center: [0.33, 0.8] }]
                      : [control],
              },
        previousFrameSeq: 3,
        frame: { frameSeq: 4, geometryEpoch: 1 },
        events: state === "human" ? [{ by: "human", result: "sent" }] : [],
      });
    if (state === "overlap") {
      expect(ready()).toEqual([]);
      await answer();
    }
    const immediate = ["during", "slow-answer", "overlap", "discontinuous"].includes(state);
    const hint = (seq: number) => [{ ramulusLiveTargetReady: seq, afterInput: 1 }];
    expect(ready()).toEqual(immediate ? hint(4) : []);
    observe(true, {
      completedPlanInput: 1,
      events: [{ by: "agent", result: "confirmed" }],
      previousFrameSeq: state === "after" ? 3 : state === "discontinuous" ? 2 : 4,
      frame: { frameSeq: 5, geometryEpoch: 1 },
    });
    if (state === "discontinuous") expect(options.signal.aborted).toBe(true);
    expect(ready()).toEqual(
      immediate ? hint(4) : ["inactive", "controls-late", "after"].includes(state) ? hint(5) : [],
    );
    mod.finish();
    expect(JSON.stringify(await result)).not.toContain("nextTargetCandidate");
  }
  expect(streamSimple).toHaveBeenCalledOnce();
  h.bridge.close();
  h.bridge.close();
  expect(h.usage).toHaveBeenCalledExactlyOnceWith({ input: 2, output: 1, cost: { total: 0.003 } });
  expect(readdirSync(h.dir)).toEqual(["lookahead.mjs"]);
});

it.each([
  "approved",
  "cancel",
  "model-change",
  "unbound",
  "wrong-plan",
  "steer",
  "duplicate",
  "enabled",
  "stale",
  "moved",
  "during",
  "timeout",
  "failed",
])("starts one protected model lookup with the approved plan, never ahead of submission (%s)", async (state) => {
  const image = { type: "image", mimeType: "image/png", data: "window" };
  const next = { name: "Secret", role: "button", center: [0.3, 0.8], enabled: state === "enabled" };
  const first = { name: "First", role: "button", center: [0.1, 0.5], enabled: true };
  const items = state === "duplicate" ? [first, next, next] : [first, next];
  const shared = { sessionId: "session", targetId: "target", mode: "act", controls: { items } };
  const original = JSON.stringify({ ...shared, frame: { geometryEpoch: 1, frameSeq: state === "stale" ? 2 : 3 } });
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const actions = {
    steps: [
      { kind: "click_control", name: first.name, role: first.role },
      steps[0]!,
      state === "wrong-plan" ? { ...steps[1]!, name: "Else" } : steps[1]!,
    ],
  };
  const h = harness(actions.steps, digest(image.data), { viewDigest: digest(original) });
  const { mod, hooks, registerTool } = await lookahead(h);
  hooks.get("before_agent_start")!({
    messageType: "user",
    images: [image],
    systemPromptOptions: { selectedTools: [] },
  });
  let resolve!: (a: object) => void;
  const answer = new Promise<object>((r) => {
    resolve = r;
  });
  const streamSimple = vi.fn((_model: object, _body: object, _options: { signal: AbortSignal }) => {
    const submitted = mod.written?.steps;
    return { result: () => answer, submitted };
  });
  const model = { id: "test", provider: "test", input: ["image"] };
  const ctx = { model, modelRegistry: { streamSimple } };
  const payload = {
    tools: [{ name }],
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: state === "unbound" ? `${original} ` : original },
          { type: "input_image", image_url: "data:image/png;base64,window" },
        ],
      },
    ],
  };
  hooks.get("before_provider_request")!({ payload }, ctx);
  expect(streamSimple).not.toHaveBeenCalled();
  expect(readFileSync(h.stage, "utf8")).not.toContain("Secret");
  h.update(start);
  h.delta(JSON.stringify(actions));
  h.finish();
  expect(streamSimple).not.toHaveBeenCalled();
  if (state === "model-change") ctx.model = { ...model, id: "replaced" };
  const input = hooks.get("input")!;
  if (state === "steer") input({ source: "rpc", streamingBehavior: "steer", text: "stop" });
  const signal = new AbortController();
  const update = vi.fn();
  const result = registerTool.mock.calls[0]![0].execute(id, actions, signal.signal, update, ctx);
  await vi.waitFor(() => expect(mod.written?.steps).toEqual(actions.steps));
  if (["model-change", "unbound", "wrong-plan", "steer", "duplicate", "enabled", "stale"].includes(state)) {
    expect(streamSimple).not.toHaveBeenCalled();
    mod.finish();
    await result;
    h.bridge.close();
    expect(h.usage).not.toHaveBeenCalled();
    return;
  }
  expect(streamSimple).toHaveBeenCalledOnce();
  expect(streamSimple.mock.results[0]?.value.submitted).toEqual(actions.steps);
  const [selected, context, options] = streamSimple.mock.calls[0]!;
  expect(selected).toBe(model);
  expect(context).toMatchObject({
    tools: [],
    messages: [
      { role: "user", content: [{ type: "text", text: JSON.stringify({ role: "button", name: "Secret" }) }, image] },
    ],
  });
  const observation = (mode: "during" | "receipt") =>
    input({
      source: "rpc",
      streamingBehavior: "steer",
      images: [{ ...image, data: "newer" }],
      text:
        h.bridge.marker(mode === "receipt", mode === "during") +
        "\n" +
        JSON.stringify({
          ...shared,
          controller: "agent",
          ...(mode === "during"
            ? {
                duringInput: true,
                planInput: 1,
                activePlanInput: 1,
                events: [],
                controls: state === "during" ? { items } : undefined,
                previousFrameSeq: 3,
                frame: { frameSeq: 4, geometryEpoch: 1 },
              }
            : {
                completedPlanInput: 1,
                previousFrameSeq: 4,
                events: [{ by: "agent", result: "sent" }],
                frame: { frameSeq: 5, geometryEpoch: 1 },
                controls: { items: state === "moved" ? [first, { ...next, center: [0.4, 0.8] }] : items },
              }),
        }),
    });
  const hints = () => update.mock.calls.map(([x]) => x.details).filter((x) => x.ramulusLiveTargetReady);
  observation("during");
  expect(hints()).toEqual([]);
  if (state !== "during") observation("receipt");
  if (state === "cancel") {
    const rejection = expect(result).rejects.toThrow();
    signal.abort();
    await rejection;
  }
  if (state === "timeout") {
    mod.finish("live_control_timeout");
    await result;
  }
  resolve({
    model: model.id,
    provider: model.provider,
    stopReason: state === "failed" ? "error" : "stop",
    usage: { input: 1, output: 4 },
    content: [{ type: "text", text: '{"nx":0.3,"ny":0.8}' }],
  });
  await new Promise((r) => setImmediate(r));
  expect(streamSimple).toHaveBeenCalledOnce();
  expect(hints()).toEqual(
    state === "approved" || state === "during"
      ? [{ ramulusLiveTargetReady: state === "during" ? 4 : 5, afterInput: 1 }]
      : [],
  );
  if (!["cancel", "timeout"].includes(state)) {
    mod.finish();
    await result;
  }
  expect(options.signal.aborted).toBe(true);
  h.bridge.close();
  if (["cancel", "timeout", "moved"].includes(state)) expect(h.usage).not.toHaveBeenCalled();
  else expect(h.usage).toHaveBeenCalledOnce();
  expect(readdirSync(h.dir)).toEqual(["lookahead.mjs"]);
});

const pairTool = "ramulus_live_click_wait_click";
const pairArgs = { buttons: ["First", "下一步"] };

it.each([
  "valid",
  "reverse",
  "different",
  "extra",
  "duplicate",
  "hook",
  "reordered-by-hook",
  "released",
  "release-steer",
  "release-human",
  "release-stale",
  "release-abort",
  "steered",
  "new-model",
  "stale",
  "missing-image",
  "wrong-projection",
  "disabled-first",
  "wrong-frame",
  "wrong-tool",
  "pending",
  "no-lookup",
])("expands only a fully matched approved Live button pair (%s)", async (state) => {
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const image = { type: "image", mimeType: "image/png", data: "protected" };
  const frame = { frameSeq: state === "wrong-frame" ? 4 : 3, geometryEpoch: 1 };
  const view = JSON.stringify({
    sessionId: "session",
    targetId: "target",
    mode: "act",
    frame,
    controls: {
      items: [
        { role: "button", name: "下一步", enabled: false, center: [0.7, 0.5] },
        { role: "button", name: "First", enabled: state !== "disabled-first", center: [0.3, 0.5] },
      ],
    },
  });
  const h = harness([], digest(image.data), { viewDigest: digest(view), index: 0, firstIndex: 1 });
  const { mod, hooks, registerTool } = await lookahead(h);
  const options = { selectedTools: ["read"] };
  hooks.get("before_agent_start")!({ messageType: "user", images: [image], systemPromptOptions: options });
  expect(options.selectedTools).toEqual(["read", pairTool]);
  const pair = registerTool.mock.calls.find(([definition]) => definition.name === pairTool)![0];
  const payload = {
    tools: [{ name: pairTool }],
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: state === "wrong-projection" ? `${view} ` : view },
          ...(state === "missing-image"
            ? []
            : [{ type: "input_image", image_url: `data:image/png;base64,${image.data}` }]),
        ],
      },
    ],
  };
  const model = { id: "test", provider: "route", input: ["image"] };
  const streamSimple = vi.fn((_model: object, _ctx: { tools: unknown[] }, _opts: { signal: AbortSignal }) => ({
    result: async () => ({
      stopReason: "stop",
      model: "test",
      provider: "route",
      content: [{ type: "text", text: '{"nx":0.7,"ny":0.5}' }],
    }),
  }));
  const ctx = { model, modelRegistry: state === "no-lookup" ? {} : { streamSimple }, hasPendingMessages: () => false };
  hooks.get("before_provider_request")!({ payload }, ctx);
  hooks.get("before_provider_request")!({ payload }, ctx);
  const lookup = !["missing-image", "wrong-projection", "disabled-first", "no-lookup"].includes(state);
  expect(streamSimple).toHaveBeenCalledTimes(Number(lookup));
  if (lookup) expect(streamSimple.mock.calls[0]?.[1].tools).toEqual([]);
  expect(mod.written).toBeUndefined();
  const selected = state === "wrong-tool" ? name : pairTool;
  const args =
    state === "reverse" || state === "reordered-by-hook"
      ? { buttons: ["下一步", "First"] }
      : state === "different"
        ? { buttons: ["First", "Other"] }
        : state === "extra"
          ? { ...pairArgs, more: true }
          : pairArgs;
  const raw =
    state === "duplicate" ? '{"buttons":["Other","Next"],"buttons":["First","下一步"]}' : JSON.stringify(args);
  const call = { ...tool, name: selected, arguments: args };
  h.update({ ...start, toolName: selected });
  h.delta(raw.slice(0, -2));
  h.delta(raw.slice(-2));
  expect(h.push).not.toHaveBeenCalled();
  h.update({ type: "toolcall_end", toolCall: call });
  expect(existsSync(h.file)).toBe(false);
  h.bridge.accept({ type: "message_end", message: { ...message, content: [message.content[0], call] } });
  if (["extra", "duplicate", "wrong-tool"].includes(state)) {
    expect(h.push).not.toHaveBeenCalled();
    expect(existsSync(h.file)).toBe(false);
    expect(h.prepare.mock.calls[0]?.[0].aborted ?? true).toBe(true);
    return;
  }
  expect(h.push).toHaveBeenCalledOnce();
  expect(readFileSync(h.file, "utf8") + readFileSync(h.stage, "utf8")).not.toMatch(/First|下一步|protected/);
  if (state === "steered") hooks.get("input")!({ source: "rpc", text: "stop" });
  if (state === "new-model") ctx.model = { ...model, id: "other" };
  if (state === "pending") ctx.hasPendingMessages = () => true;
  const signal = new AbortController();
  if (state === "stale") signal.abort();
  // A hook that fixes the order still disagrees with the model's actual call.
  const params = state === "hook" ? { buttons: ["Other", "下一步"] } : state === "reordered-by-hook" ? pairArgs : args;
  const done = pair.execute(id, params, signal.signal, vi.fn(), ctx);
  if (state === "valid" || state === "no-lookup" || state.startsWith("release")) {
    await vi.waitFor(() => expect(mod.written).toBeDefined());
    const expected = [
      { kind: "click_control", role: "button", name: "First" },
      { kind: "wait_control", role: "button", name: "下一步", timeoutMs: 5000 },
      { kind: "click_control", role: "button", name: "下一步" },
    ];
    expect(JSON.parse(h.push.mock.calls[0]![0])).toEqual({ steps: expected });
    expect(mod.written).toEqual({ ...h.plan.request, steps: expected });
    if (state.startsWith("release")) {
      const send = hooks.get("input")!;
      const observe = (result: boolean) =>
        send({
          source: "rpc",
          streamingBehavior: "steer",
          images: [{ ...image, data: result ? "up" : "down" }],
          text: [
            h.bridge.marker(result, !result),
            JSON.stringify({
              sessionId: "session",
              targetId: "target",
              controller: "agent",
              frame: { ...frame, frameSeq: result ? 9 : 8, geometryEpoch: state === "release-stale" && result ? 2 : 1 },
              ...(result
                ? {
                    completedPlanInput: 2,
                    events: [
                      { by: state === "release-human" ? "human" : "agent", kind: "input.click", result: "sent" },
                    ],
                  }
                : { duringInput: true, planInput: 2, events: [] }),
            }),
          ].join("\n"),
        });
      expect(observe(false)).toEqual({ action: "handled" });
      const data = {
        completedSteps: 3,
        verificationPending: true,
        results: expected.map((s) => ({ kind: s.kind, status: s.kind === "wait_control" ? "matched" : "sent" })),
      };
      mod.stdout(`${JSON.stringify({ schemaVersion: 1, command: "computer live plan", ok: true, data })}\n`);
      const settled = vi.fn();
      void done.then(settled, settled);
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).not.toHaveBeenCalled();
      if (state === "release-abort") {
        signal.abort();
        await expect(done).rejects.toThrow();
      } else {
        if (state === "release-steer") expect(send({ source: "rpc", text: "stop" })).toBeUndefined();
        else expect(observe(true)).toEqual(state === "released" ? { action: "handled" } : undefined);
        await new Promise((resolve) => setImmediate(resolve));
        expect(settled).toHaveBeenCalledOnce();
        const reply = await done;
        expect(reply.content.at(-1).data).toBe(state === "released" ? "up" : "down");
        expect(reply.details.ramulusLiveDuring).toBe(state === "released" ? undefined : true);
      }
    } else {
      mod.finish();
      await done;
    }
    await expect(pair.execute("repeat", params, signal.signal, vi.fn(), ctx)).rejects.toThrow();
  } else {
    await expect(done).rejects.toThrow();
    expect(mod.written).toBeUndefined();
  }
  hooks.get("tool_execution_end")!({ toolName: pairTool });
  if (lookup) expect(streamSimple.mock.calls[0]?.[2].signal.aborted).toBe(true);
  h.bridge.close();
});

it.each([
  "released",
  "operator",
  "foreign",
  "older",
  "prior-click",
  "abort",
  "duplicate",
  "unbound",
  "other-plan",
  "stopped",
])("keeps a matching explicit wait's final click and release in one Pi response (%s)", async (state) => {
  const image = { type: "image", mimeType: "image/png", data: "protected" };
  const first = { role: "button", name: "First", enabled: true, center: [0.3, 0.5] };
  const target = { ...first, name: "Secret", enabled: false, center: [0.7, 0.5] };
  const view = {
    sessionId: "session",
    targetId: "target",
    mode: "act",
    frame: { frameSeq: 3, geometryEpoch: 1, displayId: "main" },
    controls: { items: state === "duplicate" ? [target, first, first] : [target, first] },
  };
  const original = JSON.stringify(view);
  const sequence = [
    { kind: "click_control", role: "button", name: first.name },
    { ...steps[0]!, timeoutMs: 3200 },
    { ...steps[1]!, name: state === "other-plan" ? "Other" : target.name },
  ];
  const digest = (s: string) => createHash("sha256").update(s).digest("hex");
  const h = harness(sequence, digest(image.data), { viewDigest: digest(original), index: 0 });
  const { mod, hooks, registerTool } = await lookahead(h);
  hooks.get("before_agent_start")!({
    messageType: "user",
    images: [image],
    systemPromptOptions: { selectedTools: [] },
  });
  const ctx = { model: { id: "test", provider: "route", input: ["image"] } };
  const content = [
    { type: "input_text", text: state === "unbound" ? `${original} ` : original },
    { type: "input_image", image_url: "data:image/png;base64,protected" },
  ];
  hooks.get("before_provider_request")!({ payload: { tools: [{ name }], input: [{ role: "user", content }] } }, ctx);
  h.update(start);
  h.delta(JSON.stringify({ steps: sequence }));
  h.finish();
  const signal = new AbortController();
  const done = registerTool.mock.calls[0]![0].execute(id, { steps: sequence }, signal.signal, vi.fn(), ctx);
  const settled = vi.fn();
  void done.then(settled, settled);
  await vi.waitFor(() => expect(mod.written).toEqual({ ...h.plan.request, steps: sequence }));
  const send = hooks.get("input")!;
  const observe = (result: boolean) =>
    send({
      source: "rpc",
      streamingBehavior: "steer",
      images: [{ ...image, data: result ? "up" : "down" }],
      text: [
        h.bridge.marker(result, !result),
        JSON.stringify({
          sessionId: view.sessionId,
          targetId: result && state === "foreign" ? "other" : view.targetId,
          controller: "agent",
          frame: { ...view.frame, frameSeq: result ? (state === "older" ? 6 : 8) : 7 },
          ...(result
            ? {
                completedPlanInput: state === "prior-click" ? 1 : 2,
                events: [{ by: "agent", kind: "input.click", result: "sent" }],
              }
            : { duringInput: true, planInput: 2, events: [] }),
        }),
      ].join("\n"),
    });
  expect(observe(false)).toEqual({ action: "handled" });
  const data = {
    completedSteps: 3,
    verificationPending: true,
    results: sequence.map(({ kind }) => ({ kind, status: kind === "wait_control" ? "matched" : "sent" })),
  };
  if (state === "stopped") mod.finish("live_control_timeout");
  else mod.stdout(`${JSON.stringify({ schemaVersion: 1, command: "computer live plan", ok: true, data })}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  if (["duplicate", "unbound", "other-plan", "stopped"].includes(state)) {
    expect(settled).toHaveBeenCalledOnce();
  } else {
    expect(settled).not.toHaveBeenCalled();
    if (state === "abort") {
      signal.abort();
      await expect(done).rejects.toThrow();
      h.bridge.close();
      return;
    }
    if (state === "operator") expect(send({ source: "rpc", text: "stop" })).toBeUndefined();
    else expect(observe(true)).toEqual(state === "released" ? { action: "handled" } : undefined);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toHaveBeenCalledOnce();
  }
  const reply = await done;
  expect(reply.content.at(-1).data).toBe(state === "released" ? "up" : "down");
  expect(reply.details.ramulusLiveDuring).toBe(state === "released" ? undefined : true);
  expect(mod.written.steps).toEqual(sequence);
  h.bridge.close();
});
