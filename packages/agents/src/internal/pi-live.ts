import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentLivePlan } from "@ramulus/core";
import { arr, type JsonObject, obj, str } from "./json.ts";

import { piLivePoint } from "./pi-live-point.ts";
import { piLiveWait } from "./pi-live-wait.ts";

const name = "ramulus_live_plan";
const pointName = "ramulus_live_point";
const pairName = "ramulus_live_click_wait_click";
// Both ends use this exact expansion. The Host compares the streamed
// steps with the command that Pi's approved execute callback submits.
const pairSteps = [
  { kind: "click_control", role: "button" },
  { kind: "wait_control", role: "button", timeoutMs: 5000 },
  { kind: "click_control", role: "button" },
] as const;

// Staged in Pi's existing private extension directory. The tool sees no
// request until the root assistant has produced one consistent plan. Pi's
// tool_execution_start precedes permission hooks. Only execute() calls the CLI.
export const piLiveExtension = `
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

function installLive(pi) {
  const name = "${name}";
  const pointName = "${pointName}";
  const pairName = "${pairName}";
  const pairSteps = ${JSON.stringify(pairSteps)};
  let pairRegistered = false;
  let registered = false;
  let pointRegistered = false;
  ${piLivePoint}
  ${piLiveWait}
  function liveUsage({input,output,cacheRead,cacheWrite,reasoning,cost}) {
    return {input,output,cacheRead,cacheWrite,reasoning,cost:{total:cost?.total}};
  }
  let turn;
  let warm, nextClient;
  let receiving;
  let superseded;
  let summary;
  function isObservation(text,image) {
    return typeof text === "string" && text.startsWith("[Live observation ") &&
      image?.type === "image" && decodeView([{text}])?.sessionId === summary.sessionId;
  }
  // A passive RPC observation sent before the tool starts can reach Pi's
  // queue *after* the tool result. Only omit that exact older picture from
  // model context when its direct successor is already in the same reply.
  function stamp(text, image) {
    if (typeof text !== "string" || image?.type !== "image" || typeof image.data !== "string") return;
    return createHash("sha256").update(text).update("\\0").update(image.data).digest("hex");
  }
  pi.on("context", ({ messages }) => {
    if (summary) {
      const index = Array.isArray(messages) ? messages.findLastIndex(m =>
        m.role === "toolResult" && m.toolCallId === summary.callId && m.toolName === summary.tool) : -1;
      // A paired receipt can be queued while the answer is streaming.
      // Allow a finished text reply before that observation. A new user
      // request or another tool call always ends this association.
      summary.ready = index >= 0 && messages.slice(index+1).every(m => {
        if (m.role === "assistant") return m.stopReason === "stop" && Array.isArray(m.content) &&
          m.content.every(c=>c.type === "text" || c.type === "thinking");
        return m.role === "user" && Array.isArray(m.content) && m.content.length === 2 &&
          isObservation(m.content[0]?.text,m.content[1]);
      });
    }
    if (!superseded || !Array.isArray(messages)) return;
    const i = messages.findIndex(m => m.role === "toolResult" && (m.toolName === name || m.toolName === pairName) &&
      m.toolCallId === superseded.callId && !m.isError);
    if (i < 0) return;
    const result = messages[i].content, queued = messages[i + 1];
    if (queued?.role !== "user" || !Array.isArray(queued.content) || queued.content.length !== 2 ||
        queued.content[0]?.type !== "text" || !Array.isArray(result) || result[1]?.type !== "text" ||
        stamp(queued.content[0].text,queued.content[1]) !== superseded.older ||
        stamp(result[1].text,result[2]) !== superseded.newer) return;
    return {messages:messages.toSpliced(i + 1, 1)};
  });
  function decodeView(blocks) {
    try { return JSON.parse(blocks[0].text.split("\\n").at(-1)); } catch { return undefined; }
  }
  function namedCenter(view, step) {
    const controls = view?.controls?.items;
    if (!Array.isArray(controls)) return;
    const found = controls.filter(c => c.role === step.role && c.name === step.name);
    if (found.length !== 1) return;
    const { center, enabled, selected, focused } = found[0];
    if (!Array.isArray(center) || center.length !== 2 || !center.every(v => Number.isFinite(v) && v>=0 && v<=1)) return;
    return {center, enabled, selected, focused};
  }
  // A mouse-up can repaint the previous button while leaving the upcoming
  // control unchanged. Match only that exact intermediate receipt and a
  // unique, unchanged target. Never carry predicted pixels to a new frame.
  function reconcile(draft, view, latest) {
    const prior = draft.view;
    if (draft.live.aborted || draft.rechecked || !prior.sessionId || !prior.targetId ||
        view?.completedPlanInput !== prior.activePlanInput || view.sessionId !== prior.sessionId ||
        view.targetId !== prior.targetId || view.controller !== "agent" || view.liveGesture ||
        view.skipped || view.events?.length !== 1 || view.events[0].by !== "agent" ||
        !["sent","confirmed"].includes(view.events[0].result) ||
        view.previousFrameSeq !== prior.frame.frameSeq || !Number.isSafeInteger(view.frame?.frameSeq) ||
        view.frame.frameSeq <= prior.frame.frameSeq || view.frame.geometryEpoch !== prior.frame.geometryEpoch ||
        view.frame.displayId !== prior.frame.displayId) return false;
    const before = namedCenter(prior,draft.next);
    const after = namedCenter(view,draft.next);
    if (!before || JSON.stringify(before) !== JSON.stringify(after)) return false;
    draft.rechecked = after.center;
    draft.latest = latest;
    draft.view = view;
    if (draft.point) locate(draft);
    return true;
  }
  function locate(draft) {
    const {point, rechecked, view} = draft;
    const center = rechecked ?? namedCenter(view,draft.next)?.center;
    if (center && Math.hypot(center[0]-point.nx, center[1]-point.ny)>0.04) {
      delete draft.candidate;
      return;
    }
    draft.candidate={forFrameSeq:view.frame.frameSeq,nx:center?.[0]??point.nx,ny:center?.[1]??point.ny};
  }
  // Ask Pi's selected model about one upcoming named wait while the
  // preceding input is pending. Never issue tools or extend the main turn.
  // Only a location for this exact view can inform the native reply.
  async function prepareNext(slot) {
    const { ctx, signal, steps, latest } = slot;
    if (!ctx?.modelRegistry?.streamSimple || !ctx.model?.input?.includes("image") ||
        slot.draft || slot.early || slot.retired || signal?.aborted || ctx.hasPendingMessages?.()) return;
    const view = decodeView(latest);
    const n = view?.activePlanInput;
    if (!view) return;
    const seq = view.frame?.frameSeq;
    if (!view.duringInput || !Number.isSafeInteger(n) || n<1 || !Number.isSafeInteger(seq)) return;
    let count = 0;
    const current = steps.findIndex(step => step.kind !== "wait_control" && ++count === n);
    const next = steps[current + 1];
    if (current < 0 || next?.kind !== "wait_control" || !["click","click_control","wheel","key_press"].includes(steps[current].kind)) return;
    if (JSON.parse(readFileSync(statePath + ".live","utf8")).id !== slot.id) return;
    const cancel = new AbortController();
    const budget = AbortSignal.timeout(Math.min(next.timeoutMs ?? 1000,5000));
    const live = AbortSignal.any([cancel.signal, budget, ...(signal ? [signal] : [])]);
    const draft = slot.draft = { cancel, live, latest, view, next };
    const { model } = ctx;
    const answer = await queryTarget(ctx, model, next, latest[1], live);
    if (answer.usage) draft.usage = liveUsage(answer.usage);
    if (receiving !== slot || slot.latest !== draft.latest || live.aborted || ctx.hasPendingMessages?.() ||
        ctx.model?.provider !== model.provider || ctx.model?.id !== model.id) return;
    const point = targetPoint(answer);
    if (point) {
      draft.point = point;
      locate(draft);
      if (draft.candidate) slot.update({content:[], details:{ramulusLiveTargetReady:draft.candidate.forFrameSeq,afterInput:n}});
    }
  }

  // Only protected RPC observations tagged by this exact turn can be
  // folded into a tool result. Human steering always stays in Pi's queue.
  pi.on("input", event => {
    if (summary && !(event.source === "rpc" && event.streamingBehavior === "steer" &&
        event.images?.length === 1 && isObservation(event.text,event.images[0]))) summary = undefined;
    if (pointing?.accept(event)) return { action:"handled" };
    pointing?.cancel.abort();
    const slot = receiving ?? turn;
    // Human steering and unrelated observations always retire the draft.
    const retire = () => {
      if (slot) slot.retired=true;
      if (slot?.pairView) slot.wake?.();
      nextClient?.child?.kill();
      nextClient = undefined;
      slot?.draft?.cancel.abort();
      slot?.early?.cancel.abort();
      slot?.points?.cancel.abort();
    };
    if (!slot || slot.result || event.source !== "rpc" || event.streamingBehavior !== "steer" ||
        event.images?.length !== 1 || event.images[0]?.type !== "image" || typeof event.text !== "string") return retire();
    const line = event.text.indexOf("\\n");
    const marker = event.text.slice(0, line);
    const prefix = "[Live observation " + slot.id + " ";
    if (line < 0 || !marker.startsWith(prefix) || !marker.endsWith("]")) return retire();
    const mode = marker.slice(prefix.length).split(" ")[0];
    if (mode === "queued" && slot === turn && !slot.queued) {
      const view = decodeView([{text:event.text}]);
      const older = stamp(event.text,event.images[0]);
      if (older && view?.sessionId === slot.sessionId && view.targetId && view.controller === "none" &&
          !view.liveGesture && !view.skipped && view.events?.length === 0 && Number.isSafeInteger(view.frame?.frameSeq))
        slot.queued = {older,frame:view.frame,target:view.targetId};
      // Leave Pi's native steering intact, including when no tool runs.
      return retire();
    }
    if (mode !== "result" && mode !== "view" && mode !== "during") return retire();
    // Only fold this plan's own click receipts. A human gesture, a
    // changed window or a lost input stays in the native steering queue.
    if (slot.pairView) {
      const v = decodeView([{text:event.text}]);
      const base = slot.pairView;
      const click = v?.events?.[0];
      const input = mode === "result" ? v?.completedPlanInput : mode === "during" ? v?.planInput : undefined;
      if (slot.retired || !v || v.sessionId !== base.sessionId || v.targetId !== base.targetId ||
          v.frame?.geometryEpoch !== base.frame.geometryEpoch || v.frame.displayId !== base.frame.displayId ||
          !Number.isSafeInteger(v.frame.frameSeq) || v.frame.frameSeq <= base.frame.frameSeq ||
          (mode !== "view" && (![1,2].includes(input) || input < (slot.lastInput ?? 0))) ||
          v.controller === "human" || v.liveGesture || v.skipped ||
          (mode === "result" ? (v.events?.length !== 1 || click?.by !== "agent" || click.kind !== "input.click" ||
            !["sent","confirmed"].includes(click.result)) : v.events?.length !== 0)) return retire();
      if (input !== undefined) slot.lastInput = input;
      slot.pairView = v;
    }
    if (!slot.update) {
      // A wait can resolve while the assistant is still generating.
      // Acknowledge that passive frame before an execute callback
      // exists. Only its nonce crosses the filesystem, never an image.
      if (mode !== "view") return retire();
      try {
        writeFileSync(statePath + "." + slot.id + ".ack", marker, { flag:"wx", mode:0o600 });
      } catch { return; }
    }
    slot.latest = [{type:"text", text:event.text.slice(line+1)}, event.images[0]];
    // An intermediate click receipt must not seal the picture for a
    // later click. The CLI carries the full ordered receipt list. Only
    // replace a single matched agent result, never a human gesture.
    const view = decodeView(slot.latest);
    if (slot.early) matchWait(slot,mode,view);
    const last = slot.steps?.filter(s => s.kind !== "wait_control").length;
    const intermediate = Number.isSafeInteger(view?.completedPlanInput) &&
      view.completedPlanInput > 0 && view.completedPlanInput < last;
    if (slot.draft && !(mode === "result" && intermediate && reconcile(slot.draft, view, slot.latest))) retire();
    slot.result = mode === "result" && !intermediate;
    slot.during = mode === "during" && (last === 1 || view?.planInput === last);
    slot.update?.({content: [], details:{ramulusLiveObservation:marker}});
    if (mode === "during" && receiving === slot && !slot.settling) void prepareNext(slot).catch(()=>{});
    if (slot.result || (slot.during && !slot.pairView)) slot.wake?.();
    return { action:"handled" };
  });
  function discard() {
    pointing?.cancel.abort();
    turn?.early?.cancel.abort();
    turn?.points?.cancel.abort();
    receiving?.early?.cancel.abort();
    receiving?.draft?.cancel.abort();
    receiving = undefined;
    warm?.child?.kill();
    nextClient?.child?.kill();
    warm = nextClient = undefined;
    turn = undefined;
  }
  function prepare(sessionId) {
    let child, expected;
    const done = new Promise(resolve => {
      child = execFile(process.env.RAMULUS_CLI_BIN,
        ["computer", "live", "plan", sessionId, "--input", "-", "--json"],
        { timeout: 30000, maxBuffer: 65536, windowsHide: true },
        (error, stdout) => {
          if (!error) {
            try {
              const { data, ok } = JSON.parse(stdout);
              if (ok && Array.isArray(data?.results) && data.completedSteps === data.results.length) return resolve(data);
            } catch {}
          }
          resolve(null);
        });
      // The CLI writes a single JSON envelope after the Host returns.
      // Do not make the next inference wait for Node to unload. Only a
      // complete, matching success may win this race. Unknown, partial and
      // error outcomes still pass through the process completion handler.
      let buffer = "";
      child.stdout?.on("data", chunk => {
        if (buffer === undefined) return;
        if (!expected || buffer.length + chunk.length > 65536) { buffer = undefined; return; }
        buffer += chunk;
        if (!buffer.endsWith("\\n")) return;
        try {
          const {ok, schemaVersion, command, data} = JSON.parse(buffer);
          if (ok === true && schemaVersion === 1 && command === "computer live plan" && !data?.stopped &&
              data?.completedSteps === expected.length && typeof data.verificationPending === "boolean" &&
              Array.isArray(data.results) && data.results.length === expected.length &&
              data.results.every((r,i)=>r.kind === expected[i].kind && (r.kind === "wait_control"
                ? r.status === "matched" : r.status === "confirmed" || r.status === "sent" && data.verificationPending))) {
            buffer = undefined;
            resolve(data);
          }
        } catch {}
      });
      child.stdin?.on("error", () => resolve(null));
    });
    return { child, done: done.catch(() => null), submit(request) {
      expected = request.steps;
      child.stdin.end(JSON.stringify(request));
    } };
  }
  async function claim(active, callId, tool, signal) {
    if (!active || active.used || !process.env.RAMULUS_CLI_BIN) throw new Error("No active Live request.");
    active.used = true;
    // The native RPC event and this callback travel on different queues.
    let binding;
    const end = performance.now() + 1000;
    while (performance.now() < end) {
      signal?.throwIfAborted();
      try {
        binding = JSON.parse(await readFile(statePath + "." + active.id, "utf8"));
        break;
      } catch { await delay(10, undefined, { signal }); }
    }
    if (!binding || binding.tool !== tool || binding.callId !== callId || binding.sessionId !== active.sessionId)
      throw new Error("Live request expired. Do not replay.");
    signal?.throwIfAborted();
    if (!active.retired && (tool === pointName && active.upcomingPoints ||
        (tool === name || tool === pairName) && active.upcomingWait?.index !== undefined))
      summary = {callId,tool,sessionId:active.sessionId};
    return binding;
  }
  // Only preload a second empty client. takeClient promotes it when
  // the single writer submits the first batch. No plan is queued here.
  function warmNextClient(sessionId) {
    if (!warm || nextClient) return;
    try {
      nextClient = { ...prepare(sessionId), started:performance.now() };
    } catch {} // The writer may start a client before its first write.
  }
  function takeClient(sessionId) {
    // Only replace a dead process before writing any bytes. Never
    // retry an unknown delivery. Kill the client when Pi cancels.
    const client = warm?.child?.stdin?.writable && warm.child.exitCode === null &&
      performance.now() - warm.started < 12000 ? warm : prepare(sessionId);
    if (client !== warm) warm?.child?.kill();
    warm = nextClient;
    nextClient = undefined;
    if (!client.child?.stdin) throw new Error("Live CLI unavailable.");
    return client;
  }
  pi.on("before_provider_request", (event, ctx) => {
    // A single approved list has already finished, possibly with an
    // uncertain prefix. Request a report without another tool round.
    // This affects only the matching summary, never Pi's tool registry.
    if (summary?.ready && ["openai-responses","openai-codex-responses","openai-completions"].includes(ctx?.model?.api) &&
        Array.isArray(event.payload?.tools) && event.payload.tools.length)
      return {...event.payload,tool_choice:"none"};
    if (turn?.upcomingPoints) return predictPoints(turn,event.payload,ctx);
    else {
      try { stageWait(turn,event.payload,ctx); } catch {}
    }
  });
  pi.on("message_update", (event, ctx) => {
    if (turn?.waitView?.next) void planningWait(turn,event,ctx).catch(()=>{});
    // Only a still-streaming list may need a second submission. Load
    // its CLI without sending stdin. The writer consumes it only after
    // the first receipt.
    const job = turn?.points;
    const part = event.assistantMessageEvent;
    if (!job || job.verified || nextClient || !warm || turn.used || turn.retired || turn.latest ||
        job.failed || job.cancel.signal.aborted || event.parentToolCallId || event.message?.role !== "assistant" ||
        part?.type !== "toolcall_start" || !Number.isSafeInteger(part.contentIndex) || part.contentIndex < 0 ||
        ctx?.model?.id !== job.route.id || ctx.model.provider !== job.route.provider || ctx.hasPendingMessages?.()) return;
    const block = part.partial?.content?.[part.contentIndex];
    if ((part.toolName ?? block?.name) !== pointName || !(part.id ?? block?.id)) return;
    try {
      if (JSON.parse(readFileSync(statePath+".live","utf8")).id === turn.id)
        warmNextClient(turn.sessionId);
    } catch {} // The writer can still start its own client after approval.
  });
  const reset = () => { summary = undefined; superseded = undefined; discard(); };
  pi.on("agent_settled", reset);
  pi.on("session_shutdown", reset);
  const executePlan = tool => async (callId, args, signal, update, ctx) => {
    const active = turn;
    const binding = await claim(active, callId, tool, signal);
    active.points?.cancel.abort();
    if (turn !== active) throw new Error("Live request expired. Do not replay.");
    const steps = tool === pairName ? approvedPair(active,args,binding,ctx) : args.steps;
    const client = takeClient(active.sessionId);
    const stop = () => { active.early?.cancel.abort(); client.child.kill(); };
    signal?.addEventListener("abort", stop, { once: true });
    let result;
    turn = undefined;
    const slot = { id: active.id, latest:active.latest, update, steps, ctx, signal, early:active.early, retired:active.retired };
    if (tool === pairName) slot.pairView = active.waitView.view;
    if (slot.early) {
      const wait = orderedWait(steps);
      if (!wait || wait.name !== slot.early.next.name || typeof update !== "function") slot.early.cancel.abort();
    }
    if (typeof update === "function") receiving = slot;
    try {
      client.submit({ ...binding.request, steps });
      // An explicit timeout keeps the full plan tool. Once that plan is
      // approved, the same two buttons can share one final observation.
      if (active.waitView && !slot.pairView && receiving === slot) {
        try {
          const bound = boundWait(active,slot,binding.request);
          if (bound && active.waitView.next) slot.pairView = bound.view;
          if (bound && !slot.early && ctx.modelRegistry?.streamSimple)
            void locateWait(active,bound.view,bound.wait,ctx,slot).catch(()=>{});
        } catch {} // Neither prediction nor joining may prevent delivery.
      }
      result = await client.done;
      slot.settling=true;
      // A pressed button can repaint on release. Pi already has the
      // in-flight image. Join the protected final receipt to the same
      // tool response before asking for a summary. Never delay input.
      const join = slot.pairView && !slot.retired && result?.completedSteps === 3 &&
        result.results[2]?.status === "sent" && !ctx.hasPendingMessages?.();
      if (receiving === slot && (join || (!slot.pairView && !slot.during)) &&
          !slot.result && result?.verificationPending && !result.stopped) {
        const grace = join ? 500 : active.queued && ctx.hasPendingMessages?.() ? 240 : 80;
        await Promise.race([new Promise(resolve => {slot.wake = resolve}), delay(grace, undefined, {signal})]);
      }
    } finally {
      slot.early?.cancel.abort();
      if (slot.draft) {
        if (!slot.draft.live.aborted && slot.latest === slot.draft.latest && !result?.stopped)
          slot.candidate = slot.draft.candidate;
        slot.draft.cancel.abort();
      }
      if (receiving === slot) receiving = undefined;
      signal?.removeEventListener("abort", stop);
    }
    if (!result) throw new Error("Live outcome unknown. Verify the window before any further input. Never replay.");
    signal?.throwIfAborted();
    const content = [{type:"text", text:JSON.stringify(result)}];
    // Preserve the last authorized view only. Never attach it to another turn.
    if (slot.latest) {
      try {
        if (JSON.parse(readFileSync(statePath + ".live","utf8")).id === active.id) content.push(...slot.latest);
      } catch {}
    }
    if (active.queued && slot.result && content.length > 1 && !result.stopped) {
      const {older,frame,target} = active.queued;
      const view = decodeView(slot.latest);
      const newer = stamp(slot.latest[0].text,slot.latest[1]);
      if (newer && view?.sessionId === active.sessionId && view.targetId === target &&
          view.previousFrameSeq === frame.frameSeq && view.frame?.frameSeq > frame.frameSeq &&
          view.frame.geometryEpoch === frame.geometryEpoch && view.frame.displayId === frame.displayId &&
          view.completedPlanInput === 1 && !view.liveGesture && !view.skipped &&
          view.controller === "agent" && view.events?.every(e => e.by === "agent"))
        superseded = {callId,older,newer};
    }
    if (slot.candidate && content.length > 1)
      content.push({type:"text",text:"Advisory only for this frame. Recheck the target and never replay input. " + JSON.stringify({nextTargetCandidate:slot.candidate})});
    return {content, details:{
      ...result,
      ...(slot.during && content.length > 1 ? {ramulusLiveDuring:true} : {}),
      ...(slot.draft?.usage ? {ramulusLiveUsage:slot.draft.usage} : {})
    }};
  };
  const isLiveTool = tool => tool === name || (pointRegistered && tool === pointName) || (pairRegistered && tool === pairName);
  pi.on("tool_execution_end", event => {
    if (registered && isLiveTool(event.toolName) && !event.parentToolCallId) {
      discard();
      pi.setActiveTools(pi.getActiveTools().filter(tool => !isLiveTool(tool)));
    }
  });
  pi.on("before_agent_start", (event) => {
    reset();
    let next;
    try { next = JSON.parse(readFileSync(statePath + ".live", "utf8")); } catch {}
    if (!registered && !next) return;
    if (!Array.isArray(event.systemPromptOptions?.selectedTools) || !process.env.RAMULUS_CLI_BIN ||
      process.platform === "win32" && /[.](cmd|bat)$/i.test(process.env.RAMULUS_CLI_BIN)) return;
    if (!registered) {
      if (pi.getAllTools().some(tool => tool.name === name)) return;
      pi.registerTool({
        name, label: "Ramulus Live", defaultActive: false, exposure: "model-only",
        executionMode: "sequential",
        description: "One ordered plan for this Live Act request. Use exact visible names for wait_control and click_control. A leading wait starts during generation. Use {kind:wait_control,role:button,name:...} to wait for an enabled button. Omit selected unless explicitly checking a selection. Include all 1-8 steps in this call. Never retry an uncertain effect.",
        parameters: next.schema,
        execute: executePlan(name),
      });
      registered = true;
    }
    turn = next;
    const image = event.images?.length === 1 ? event.images[0] : undefined;
    const pair = turn?.upcomingWait?.firstIndex !== undefined;
    if (turn?.pointingImageDigest && event.messageType === "user" && image?.type === "image" &&
        typeof image.data === "string" && createHash("sha256").update(image.data).digest("hex") === turn.pointingImageDigest &&
        (pair ? pairRegistered || !pi.getAllTools().some(tool => tool.name === pairName)
              : pointRegistered || !pi.getAllTools().some(tool => tool.name === pointName))) {
      if (pair && !pairRegistered) {
        pi.registerTool({
          name:pairName, label:"Ramulus Live", defaultActive:false, exposure:"model-only",
          executionMode:"sequential", execute:executePlan(pairName),
          description:"Click the first named button, wait up to 5 seconds for the second to become enabled, then click it. Give both exact names in order. Do not retry.",
          parameters:{type:"object",additionalProperties:false,required:["buttons"],properties:{
            buttons:{type:"array",minItems:2,maxItems:2,items:{type:"string",minLength:1,maxLength:64}}
          }}
        });
        pairRegistered = true;
      }
      if (!pair && !pointRegistered) { registerPoint(); pointRegistered = true; }
      turn.image = {type:"image", data:image.data, mimeType:image.mimeType};
    }
    // Load the ordinary CLI while Pi is thinking. Stdin stays empty
    // until execute() runs after validation and all native hooks.
    const general = turn && !pair && !turn.upcomingPoints;
    if ((general || turn?.image) && process.env.RAMULUS_CLI_BIN)
      warm = { ...prepare(turn.sessionId), started: performance.now() };
    const selected = event.systemPromptOptions.selectedTools.filter(tool => !isLiveTool(tool));
    if (turn?.image) selected.push(pair ? pairName : pointName);
    // The Host has already bound a move-only list to this image. Keep
    // Pi's other tools, but don't offer a competing general action plan.
    if (general) selected.push(name);
    event.systemPromptOptions.selectedTools = selected;
  });
}
`;

/** A stage is single use. A new turn, correction or native cancellation
 * aborts the waiting Host reader even when Pi never executes the tool. */
export class PiLivePlan {
  private readonly abort = new AbortController();
  private readonly id = randomUUID();
  private call?: {
    id: string;
    index: number;
    name: string;
    targets?: number;
    stream?: ReturnType<AgentLivePlan["prepare"]>;
  };
  private raw = "";
  private ended = false;
  private bound = false;
  private readonly state: string;

  private plan?: AgentLivePlan;
  private acknowledged?: string;

  // Keep intermediate moves queued. Only offer the complete, unchanged
  // batch to the running tool. Anything else must still interrupt it.
  motionMarker(text: string, data: string) {
    if (!this.bound || this.call?.name !== pointName || !this.plan?.pointingImageDigest || this.abort.signal.aborted)
      return;
    try {
      const view = obj(JSON.parse(text.split("\n").at(-1) ?? ""));
      const frame = obj(view.frame);
      const request = this.plan.request;
      if (
        view.sessionId !== this.plan.sessionId ||
        view.view !== "unchanged" ||
        frame.geometryEpoch !== request.expectedGeometryEpoch ||
        view.previousFrameSeq !== request.observedFrameSeq ||
        typeof frame.frameSeq !== "number" ||
        !Number.isSafeInteger(frame.frameSeq) ||
        frame.frameSeq <= request.observedFrameSeq ||
        view.controller !== "agent" ||
        view.liveGesture ||
        view.skipped ||
        view.controlsChanged ||
        !Array.isArray(view.events) ||
        !view.events.length ||
        createHash("sha256").update(data).digest("hex") !== this.plan.pointingImageDigest
      )
        return;
      let count = 0;
      for (const event of view.events) {
        const n = event.count ?? 1;
        if (
          event.by !== "agent" ||
          event.kind !== "input.pointer_move" ||
          (event.result !== "sent" && event.result !== "confirmed") ||
          !Number.isSafeInteger(n) ||
          n < 1 ||
          n > 8
        )
          return;
        count += n;
      }
      const targets = this.call.targets;
      if (!targets || targets < 2 || targets > 8 || count > targets) return;
      return count === targets ? `[Live observation ${this.id} motion ${randomUUID()}]` : "defer";
    } catch {
      return;
    }
  }

  marker(result: boolean, during?: boolean) {
    if (!result && !during && !this.call && this.plan?.pointingImageDigest && !this.abort.signal.aborted)
      return `[Live observation ${this.id} queued ${randomUUID()}]`;
    return this.call?.stream && (this.bound || (!result && !during)) && !this.abort.signal.aborted
      ? `[Live observation ${this.id} ${result ? "result" : during ? "during" : "view"} ${randomUUID()}]`
      : undefined;
  }

  consumed(marker: string) {
    if (marker === this.acknowledged) {
      delete this.acknowledged;
      return true;
    }
    if (!marker.startsWith(`[Live observation ${this.id} view `)) return false;
    const ack = `${this.state}.${this.id}.ack`;
    try {
      if (readFileSync(ack, "utf8") !== marker) return false;
      rmSync(ack);
      return true;
    } catch {
      return false;
    }
  }

  owns(id: string) {
    return this.bound && this.call?.id === id;
  }

  private readonly usage: ((value: JsonObject) => void) | undefined;
  constructor(directory: string, plan: AgentLivePlan, usage?: (value: JsonObject) => void) {
    this.usage = usage;
    this.plan = plan;
    this.state = join(directory, "state");
    this.publish("live", {
      id: this.id,
      sessionId: plan.sessionId,
      schema: plan.inputSchema,
      pointingImageDigest: plan.pointingImageDigest,
      upcomingWait: plan.upcomingWait,
      upcomingPoints: plan.upcomingPoints,
    });
  }

  private publish(key: string, value: unknown) {
    const path = `${this.state}.${key}`;
    writeFileSync(`${path}.tmp`, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    renameSync(`${path}.tmp`, path);
  }

  close() {
    if (this.abort.signal.aborted) return;
    this.abort.abort();
    this.raw = "";
    delete this.call;
    if ((this.plan?.upcomingWait || this.plan?.upcomingPoints) && this.usage) {
      try {
        const value = obj(JSON.parse(readFileSync(`${this.state}.${this.id}.usage`, "utf8")));
        this.usage({ ...value, cost: { total: value.cost } });
      } catch {
        // No completed auxiliary usage for this turn.
      }
    }
    delete this.plan;
    for (const key of ["live", this.id, `${this.id}.ack`, `${this.id}.usage`]) {
      try {
        rmSync(`${this.state}.${key}`, { force: true });
      } catch {
        /* Removed with the private stage. */
      }
    }
  }

  accept(frame: JsonObject) {
    if (!this.plan || this.abort.signal.aborted || frame.parentToolCallId) return;
    try {
      if (frame.type === "tool_execution_end" && this.call && frame.toolCallId === this.call.id) {
        const result = obj(frame.result);
        const details = obj(result.details);
        if (
          this.bound &&
          !frame.isError &&
          details.ramulusLiveDuring === true &&
          !details.stopped &&
          arr(result.content).some((block) => obj(block).type === "image")
        )
          this.call.stream?.observed();
        return this.close();
      }
      if (this.bound) {
        if (frame.type === "tool_execution_update" && this.call && frame.toolCallId === this.call.id) {
          const details = obj(obj(frame.partialResult).details);
          const marker = str(details.ramulusLiveObservation);
          const { ramulusLiveTargetReady: seq, afterInput } = details;
          if (
            typeof seq === "number" &&
            Number.isSafeInteger(seq) &&
            seq >= 0 &&
            typeof afterInput === "number" &&
            Number.isSafeInteger(afterInput) &&
            afterInput > 0 &&
            afterInput <= 8
          )
            this.call.stream?.prepared?.(seq, afterInput);
          if (marker.startsWith(`[Live observation ${this.id} `)) this.acknowledged = marker;
        }
        return;
      }
      if (frame.type === "message_end" && obj(frame.message).role === "assistant") {
        const message = obj(frame.message);
        const content = arr(message.content);
        if (
          !this.call ||
          !this.ended ||
          message.stopReason !== "toolUse" ||
          content.filter((item) => obj(item).type === "toolCall").length !== 1
        )
          return this.close();
        const tool = obj(content[this.call.index]);
        if (
          tool.name !== this.call.name ||
          tool.id !== this.call.id ||
          !isDeepStrictEqual(tool.arguments, JSON.parse(this.raw))
        )
          return this.close();
        let pointsDigest: string | undefined;
        if (this.call.name === pointName) {
          const args = obj(tool.arguments);
          // Count separators outside strings to reject duplicate keys even
          // if JSON.parse retained the last value in the final message.
          const keys = Object.keys(args);
          if (this.raw.replace(/"(?:[^"\\]|\\.)*"/gu, "").split(":").length !== keys.length + 1) return this.close();
          if (args.startCell !== undefined) {
            const count = this.plan.upcomingPoints?.indices.length;
            if (
              keys.length !== 1 ||
              typeof args.startCell !== "string" ||
              !/^[1-8]{2}$/u.test(args.startCell) ||
              (count !== 4 && count !== 6 && count !== 8)
            )
              return this.close();
            this.call.targets = count;
          } else if (args.cells !== undefined) {
            // The native extension separately matches the entire sequence
            // against the protected projection after the permission hooks.
            if (
              keys.length !== 1 ||
              typeof args.cells !== "string" ||
              !/^[1-8]{2}(?: [1-8]{2}){3,7}$/u.test(args.cells) ||
              args.cells.split(" ").length !== this.plan.upcomingPoints?.indices.length
            )
              return this.close();
            this.call.targets = this.plan.upcomingPoints.indices.length;
          } else if (
            !Array.isArray(args.targets) ||
            !args.targets.every((s) => typeof s === "string") ||
            keys.some((k) => k !== "targets" && k !== "first") ||
            (args.first !== undefined && (!this.plan.upcomingPoints || typeof args.first !== "string"))
          )
            return this.close();
          else this.call.targets = args.targets.length;
          pointsDigest = createHash("sha256")
            .update(JSON.stringify([args.targets, args.first, args.cells, args.startCell]))
            .digest("hex");
        }
        this.publish(this.id, {
          sessionId: this.plan.sessionId,
          request: this.plan.request,
          callId: this.call.id,
          tool: this.call.name,
          ...(pointsDigest ? { pointsDigest } : {}),
          ...(this.call.name === pairName
            ? {
                buttonsDigest: createHash("sha256")
                  .update(JSON.stringify(obj(tool.arguments).buttons))
                  .digest("hex"),
              }
            : {}),
        });
        this.bound = true;
        this.raw = "";
        return;
      }
      if (frame.type !== "message_update") return;
      const event = obj(frame.assistantMessageEvent);
      const index = event.contentIndex;
      if (event.type === "toolcall_start") {
        const block = obj(arr(obj(event.partial).content)[Number(index)]);
        const id = str(event.id) || str(block.id);
        const tool = event.toolName ?? block.name;
        const pair = this.plan.upcomingWait?.firstIndex !== undefined;
        if (
          this.call ||
          !id ||
          id.length > 512 ||
          typeof index !== "number" ||
          !Number.isSafeInteger(index) ||
          index < 0 ||
          typeof tool !== "string" ||
          (pair
            ? tool !== pairName
            : this.plan.upcomingPoints
              ? tool !== pointName || !this.plan.pointingImageDigest
              : tool !== name && !(tool === pointName && this.plan.pointingImageDigest))
        )
          return this.close();
        this.call = {
          id,
          index,
          name: tool,
          ...(tool === name || tool === pairName ? { stream: this.plan.prepare(this.abort.signal) } : {}),
        };
        return;
      }
      if (event.type !== "toolcall_delta" && event.type !== "toolcall_end") return;
      if (!this.call || this.ended || index !== this.call.index) return this.close();
      if (event.type === "toolcall_end") {
        const tool = obj(event.toolCall);
        if (
          tool.name !== this.call.name ||
          tool.id !== this.call.id ||
          !isDeepStrictEqual(tool.arguments, JSON.parse(this.raw))
        )
          return this.close();
        if (this.call.name === pairName) {
          // A name may contain punctuation. Parse the array independently
          // to reject duplicate keys even when the parsed object agrees.
          const literal = /^\s*\{\s*"buttons"\s*:\s*(\[[\s\S]*\])\s*\}\s*$/u.exec(this.raw)?.[1];
          const buttons = literal && JSON.parse(literal);
          if (
            !Array.isArray(buttons) ||
            buttons.length !== 2 ||
            buttons[0] === buttons[1] ||
            buttons.some((b) => typeof b !== "string" || !b || b.length > 64)
          )
            return this.close();
          const steps = pairSteps.map((step, i) => ({ ...step, name: buttons[i === 0 ? 0 : 1] }));
          this.call.stream?.push(JSON.stringify({ steps }));
        }
        this.ended = true;
        return;
      }
      if (typeof event.delta !== "string" || this.raw.length + event.delta.length > 16384) return this.close();
      this.raw += event.delta;
      if (this.call.name === name) this.call.stream?.push(event.delta);
    } catch {
      this.close();
    }
  }
}
