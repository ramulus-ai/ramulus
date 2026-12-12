// Turn/event bookkeeping shared by the process-backed sessions.
import { type AgentEvent, AgentEventQueue, type ExecutorId, type NativeRef } from "@ramulus/core";
import { AgentError } from "./errors.ts";

/**
 * Tracks the event stream, the active turn and the Agent's pending native requests.
 *
 * Turn contract (see docs/en/architecture/agent-integration.md): a turn ends with exactly one
 * `turn.done` or one `error`. Pending requests left at the end of a turn are withdrawn with
 * `request.cancelled`.
 */
export class SessionCore<Pending> {
  readonly executor: ExecutorId;
  readonly queue = new AgentEventQueue();
  readonly pending = new Map<string, Pending>();
  readonly #disposePending: ((pending: Pending) => void) | undefined;
  #ref: NativeRef | null = null;
  #turnActive = false;
  closing = false;

  constructor(executor: ExecutorId, disposePending?: (pending: Pending) => void) {
    this.executor = executor;
    this.#disposePending = disposePending;
  }

  bindOutput(stream: { pause(): unknown; resume(): unknown }) {
    this.queue.onPressureChange = (paused) => {
      if (paused) stream.pause();
      else stream.resume();
    };
  }

  get turnActive(): boolean {
    return this.#turnActive;
  }

  get ref(): NativeRef | null {
    return this.#ref;
  }

  /** Record the native id; emits `session.ref` when it is new or changes. */
  setNativeId(nativeId: string): void {
    if (!nativeId || this.#ref?.nativeId === nativeId) return;
    this.#ref = { executor: this.executor, nativeId };
    this.emit({ type: "session.ref", ref: this.#ref });
  }

  emit(event: AgentEvent): void {
    this.queue.push(event);
  }

  beginTurn(): void {
    if (this.closing || this.queue.ended) throw new AgentError("transport_lost", "Agent session is closed", true);
    if (this.#turnActive) throw new AgentError("protocol_error", "A turn is already running");
    this.#turnActive = true;
  }

  /** Withdraw every pending request (the Agent can no longer act on them). */
  withdrawRequests(): void {
    for (const id of this.pending.keys()) this.withdraw(id);
  }

  /** Withdraw a single request the Agent no longer waits for. */
  withdraw(requestId: string): void {
    const pending = this.pending.get(requestId);
    if (pending === undefined) return;
    this.pending.delete(requestId);
    this.#disposePending?.(pending);
    this.emit({ type: "request.cancelled", requestId });
  }

  endTurn(
    status: "completed" | "interrupted" | "failed",
    message: string | null = null,
    options?: { undelivered?: boolean },
  ): void {
    if (!this.#turnActive) return;
    this.#turnActive = false;
    this.withdrawRequests();
    this.emit({
      type: "turn.done",
      status,
      message,
      ...(options?.undelivered ? { undelivered: true } : {}),
    });
  }

  /** End the active turn with a typed error. Without an active turn the error is dropped. */
  failTurn(error: AgentError): void {
    if (!this.#turnActive) return;
    this.#turnActive = false;
    this.withdrawRequests();
    this.emit(error.toEvent());
  }

  /** Abort a turn whose start request failed before the Agent accepted it. */
  abortTurnStart(): void {
    this.#turnActive = false;
    this.withdrawRequests();
  }

  /** The Agent process is gone: one `transport_lost` if mid-turn, then end the stream. */
  transportClosed(error: AgentError): void {
    if (!this.closing) this.failTurn(error);
    this.#turnActive = false;
    this.withdrawRequests();
    this.queue.end();
  }
}
