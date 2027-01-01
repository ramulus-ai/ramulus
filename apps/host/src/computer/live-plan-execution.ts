import { setTimeout as delay } from "node:timers/promises";
import type { ComputerFrameAnchor, ComputerLivePlanResult } from "@ramulus/core";
import { controlFingerprint, type LiveControl, LiveControlReadTimeout } from "./live-context.ts";
import { LivePlanDecoder, type LivePlanStep } from "./live-plan.ts";

// visibleLiveControls ranks disabled controls last. Enabling the target
// may change its rank. Compare it first, retaining every other control in
// order, including any duplicates. The target's center is still exact.
export function activationFingerprint(items: LiveControl[], name: string) {
  const index = items.findIndex((item) => item.name === name);
  const button = items[index];
  return controlFingerprint(button && index > 0 ? [button, ...items.toSpliced(index, 1)] : items);
}

function stop(code: string): never {
  throw Object.assign(new Error(code), { code });
}

// One consumer owns the writer slot for the whole call. Realtime can
// consume a contiguous low-impact prefix. A native tool awaiting approval
// can only prepare its leading wait. Neither path speculates on clicks.
export class LivePlanStream {
  private readonly early: "low-impact" | "observe" | "realtime";
  // The optional condition is Host-private. It cannot be supplied by a
  // model or CLI. It restricts a transition observed before the first delta.
  readonly activation: { name: string; fingerprint: string; current(): boolean } | undefined;
  constructor(early: "low-impact" | "observe" | "realtime" = "low-impact", activation?: LivePlanStream["activation"]) {
    this.early = early;
    this.activation = activation;
    this.decoder = new LivePlanDecoder(early === "realtime" ? "realtime" : "standard");
  }

  private readonly deadline = performance.now() + 15_000;
  private readonly decoder: LivePlanDecoder;
  private readonly steps: LivePlanStep[] = [];
  private wake?: () => void;
  private waiting?: { readonly frameSeq: number; afterInput: number; wake: () => void };
  private preparedOnce = false;
  private earlyHint?: { frameSeq: number; afterInput: number };
  private invalid = false;
  private done = false;

  push(delta: string) {
    if (this.done || this.invalid) return;
    try {
      this.steps.push(...this.decoder.push(delta));
    } catch {
      this.invalid = true;
    }
    if (this.steps.length || this.invalid) this.wake?.();
  }

  finish(args: unknown) {
    if (this.done) return;
    this.done = true;
    try {
      if (!this.invalid) this.steps.push(...this.decoder.finish(args));
    } catch {
      this.invalid = true;
    }
    this.wake?.();
  }

  // Only a fully approved click/wait/click pair has a known final button
  // and no further step that could consume its intermediate press.
  get buttonPair() {
    const [first, wait, last] = this.steps;
    return (
      this.early === "observe" &&
      this.done &&
      !this.invalid &&
      this.steps.length === 3 &&
      first?.kind === "click_control" &&
      first.role === "button" &&
      wait?.kind === "wait_control" &&
      wait.role === "button" &&
      wait.selected === undefined &&
      last?.kind === "click_control" &&
      last.role === "button" &&
      wait.name === last.name &&
      first.name !== last.name
    );
  }

  private remaining(signal: AbortSignal) {
    signal.throwIfAborted();
    const remaining = this.deadline - performance.now();
    if (remaining <= 0) stop("live_plan_timeout");
    return remaining;
  }

  private async wait(signal: AbortSignal) {
    const remaining = this.remaining(signal);
    await new Promise<void>((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        delete this.wake;
        resolve();
      };
      const timer = setTimeout(() => {
        reject(Object.assign(new Error("Incomplete Live plan"), { code: "live_plan_timeout" }));
        finish();
      }, remaining);
      timer.unref();
      signal.addEventListener("abort", finish, { once: true });
      this.wake = finish;
    });
    signal.throwIfAborted();
  }

  // Never scan past a step that needs the completed call. In particular,
  // scrolling invalidates raw coordinates even when its pixels arrive late.
  private canStart(step: LivePlanStep, index: number, scrolled: boolean) {
    if (this.activation || this.invalid) return false;
    if (this.early === "observe") return index === 0 && step.kind === "wait_control";
    if (step.kind === "wait_control") return true;
    return (
      !scrolled &&
      (step.kind === "pointer_move" || (step.kind === "wheel" && Math.abs(step.dx) + Math.abs(step.dy) <= 120))
    );
  }

  // Observe the decoded successor of this exact move without consuming
  // anything. Only read() can release a step to the writer.
  hasMoveAfter(current: Record<string, unknown>) {
    const index = this.steps.findIndex((step) => step.kind === "pointer_move" && step === current);
    return !this.invalid && index >= 0 && this.steps[index + 1]?.kind === "pointer_move";
  }

  get rejected() {
    return this.invalid;
  }

  assertValid() {
    if (this.invalid) stop("invalid_live_plan");
  }

  async *read(signal: AbortSignal) {
    let consumed = 0;
    let scrolled = false;
    while (!this.done) {
      this.remaining(signal);
      const step = this.steps[consumed];
      if (step && this.canStart(step, consumed, scrolled)) {
        consumed++;
        if (step.kind === "wheel") scrolled = true;
        // The writer asks for another step only after the last receipt.
        yield step;
      } else await this.wait(signal);
    }
    this.assertValid();
    if (this.activation) {
      const [first, second] = this.steps;
      const click = second ?? first;
      if (
        !this.activation.current() ||
        this.steps.length > 2 ||
        click?.kind !== "click_control" ||
        click.role !== "button" ||
        click.name !== this.activation.name ||
        (second &&
          (first?.kind !== "wait_control" ||
            first.selected !== undefined ||
            first.role !== "button" ||
            first.name !== this.activation.name))
      )
        stop("stale_frame_nack");
    }
    for (const step of this.steps.slice(consumed)) {
      this.remaining(signal);
      yield step;
    }
  }

  // A visual prediction may wake a single polling interval. The next
  // iteration re-reads the controls, even if the hint arrived very early.
  prepared(frameSeq: number, afterInput: number) {
    if (this.early !== "observe" || !this.done || this.invalid || this.preparedOnce) return;
    if (!this.waiting) {
      // Delivery can still be committing the protected view, or the
      // preceding input may still own the driver. Check both identities
      // against the first real wait before skipping one polling interval.
      this.earlyHint ??= { frameSeq, afterInput };
      return;
    }
    if (this.waiting.frameSeq !== frameSeq || this.waiting.afterInput !== afterInput) return;
    this.preparedOnce = true;
    this.waiting.wake();
  }

  async pause(ms: number, signal: AbortSignal, current: PlanContext["current"], afterInput: number) {
    if (this.early !== "observe" || !this.done || !afterInput || this.preparedOnce)
      return delay(ms, undefined, { signal });
    signal.throwIfAborted();
    const hint = this.earlyHint;
    delete this.earlyHint;
    if (hint && hint.frameSeq === current().frameSeq && hint.afterInput === afterInput) {
      this.preparedOnce = true;
      return;
    }
    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", wake);
        delete this.waiting;
        resolve();
      };
      const timer = setTimeout(wake, ms);
      signal.addEventListener("abort", wake, { once: true });
      this.waiting = {
        // A receipt can replace the protected frame during the sleep.
        // Check the current admitted frame, never the stale pre-poll frame.
        get frameSeq() {
          try {
            return current().frameSeq;
          } catch {
            return -1;
          }
        },
        afterInput,
        wake,
      };
    });
    signal.throwIfAborted();
  }

  async settle(signal: AbortSignal) {
    while (!this.done) await this.wait(signal);
  }
}

interface PlanContext {
  signal: AbortSignal;
  source: ComputerFrameAnchor | null;
  directOperator?: boolean;
  current(): ComputerFrameAnchor;
  observeReady?(signal: AbortSignal): Promise<void>;
  controls(signal: AbortSignal, waitingForButton?: string): Promise<LiveControl[] | undefined>;
  input(action: Record<string, unknown>, anchor: ComputerFrameAnchor): Promise<"confirmed" | "sent">;
}

async function locate(
  ctx: PlanContext,
  stream: LivePlanStream,
  afterInput: number,
  step: Extract<LivePlanStep, { kind: "wait_control" | "click_control" }>,
  waitedButton?: string,
) {
  const timeout = step.kind === "wait_control" ? (step.timeoutMs ?? 1000) : 0;
  const end = performance.now() + timeout;
  let unavailableOn: ComputerFrameAnchor | undefined;
  let reread = false;
  let missedRead = false;
  const signal = timeout ? AbortSignal.any([ctx.signal, AbortSignal.timeout(timeout)]) : ctx.signal;
  for (;;) {
    signal.throwIfAborted();
    stream.assertValid();
    const anchor = ctx.current();
    let controls: LiveControl[] | undefined;
    try {
      const waiting =
        afterInput === 1 && step.kind === "wait_control" && step.role === "button" && step.selected === undefined;
      controls = await ctx.controls(signal, waiting ? step.name : undefined);
    } catch (error) {
      signal.throwIfAborted();
      // Only one window read can be lost while waiting after an input.
      // Re-enter through current() and the full authorization path, without
      // replaying a click, renewing the wait or reusing a partial sample.
      if (
        !(error instanceof LiveControlReadTimeout) ||
        missedRead ||
        !afterInput ||
        ctx.directOperator ||
        stream.activation ||
        step.kind !== "wait_control" ||
        step.role !== "button"
      )
        throw error;
      if (performance.now() >= end) stop("live_control_timeout");
      missedRead = true;
      continue;
    }
    signal.throwIfAborted();
    if (missedRead && performance.now() >= end) stop("live_control_timeout");
    stream.assertValid();
    if (
      stream.activation &&
      (!stream.activation.current() ||
        anchor !== ctx.source ||
        ctx.current() !== anchor ||
        !controls ||
        activationFingerprint(controls, stream.activation.name) !== stream.activation.fingerprint)
    )
      stop("stale_frame_nack");
    const current = ctx.current();
    if (current === anchor) {
      if (!controls) stop("live_controls_unavailable");
      // A local activation has no model to reconcile a moved target or
      // disambiguate same-name controls from other roles.
      if (ctx.directOperator && anchor !== ctx.source) stop("stale_frame_nack");
      const matches = controls.filter((c) => c.name === step.name && (ctx.directOperator || c.role === step.role));
      if (matches.length > 1) stop("live_control_ambiguous");
      const control = matches[0];
      if (
        control &&
        control.role === step.role &&
        (ctx.directOperator || reread || missedRead ? control.enabled === true : control.enabled !== false) &&
        (step.kind !== "wait_control" || step.selected === undefined || control.selected === step.selected)
      ) {
        // AX may report the enabled state before the new pixels have
        // reached the protected view. Join that transition before the
        // next step takes fresh coordinates. Never retry a dispatch.
        if (step.kind === "wait_control" && unavailableOn === anchor) await ctx.observeReady?.(ctx.signal);
        return { control, anchor };
      }
      if (!timeout) stop("live_control_missing");
      unavailableOn = anchor;
    } else if (!timeout) {
      // A just-enabled button can repaint during its mandatory second
      // accessibility read. Discard that sample and locate once on the
      // newer view. Never rebind operator input or retry an actual click.
      if (
        reread ||
        ctx.directOperator ||
        step.role !== "button" ||
        waitedButton !== step.name ||
        current.frameSeq <= anchor.frameSeq ||
        current.geometryEpoch !== anchor.geometryEpoch ||
        current.displayId !== anchor.displayId
      )
        stop("stale_frame_nack");
      reread = true;
      continue;
    }
    await stream.pause(Math.min(40, Math.max(0, end - performance.now())), signal, ctx.current, afterInput);
    if (performance.now() >= end) stop("live_control_timeout");
  }
}

// A named condition may cross a visual change. Old coordinates cannot.
// Keep provider input, field contents and AX labels out of receipts.
export async function executeLivePlan(stream: LivePlanStream, ctx: PlanContext): Promise<ComputerLivePlanResult> {
  const results: ComputerLivePlanResult["results"] = [];
  let verificationPending = false;
  let coordinates = true;
  let inputs = 0;
  let waitedButton: string | undefined;
  let stopped: string | undefined;
  try {
    for await (const step of stream.read(ctx.signal)) {
      ctx.signal.throwIfAborted();
      let anchor = ctx.current();
      let action: Record<string, unknown> = step;
      if (step.kind === "click_control" || step.kind === "wait_control") {
        const located = await locate(ctx, stream, inputs, step, waitedButton);
        if (step.kind === "wait_control") {
          waitedButton = step.role === "button" && step.selected === undefined ? step.name : undefined;
          results.push({ kind: step.kind, status: "matched" });
          continue;
        }
        anchor = located.anchor;
        const [nx, ny] = located.control.center;
        action = { kind: "click", nx, ny };
      } else {
        if (!coordinates || anchor !== ctx.source) stop("stale_frame_nack");
        if (step.kind === "text") {
          const controls = await ctx.controls(ctx.signal);
          const focused = controls?.filter((c) => c.focused);
          if (
            !focused ||
            focused.length !== 1 ||
            !focused[0] ||
            focused[0].enabled === false ||
            !["input", "search", "combo"].includes(focused[0].role)
          )
            stop("live_focus_unverified");
        }
      }
      if (ctx.current() !== anchor || (stream.activation && !stream.activation.current())) stop("stale_frame_nack");
      ctx.signal.throwIfAborted();
      // Another argument event can retire a prefix after yield but before
      // the writer resumes. An input already in flight keeps its receipt.
      stream.assertValid();
      waitedButton = undefined;
      const status = await ctx.input(action, anchor);
      if (status !== "sent" && status !== "confirmed") stop("input_unknown");
      inputs++;
      results.push({ kind: step.kind, status });
      if (status === "sent") verificationPending = true;
      if (step.kind !== "pointer_move") coordinates = false;
    }
  } catch (err) {
    ctx.signal.throwIfAborted();
    const code = (err as { code?: unknown })?.code;
    stopped =
      err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")
        ? "live_control_timeout"
        : typeof code === "string"
          ? code
          : "live_tool_error";
    if (stopped === "input_unknown") verificationPending = true;
    // Never continue inference with a receipt for unfinished arguments.
    if (stopped !== "live_plan_timeout") {
      try {
        await stream.settle(ctx.signal);
      } catch {
        ctx.signal.throwIfAborted();
        stopped = "live_plan_timeout";
      }
    }
  }
  return { completedSteps: results.length, results, ...(stopped ? { stopped } : {}), verificationPending };
}
