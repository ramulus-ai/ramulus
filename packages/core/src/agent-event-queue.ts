// Ordered delivery from native/stdout and built-in tool producers to the Host's asynchronous event pump.
import type { AgentEvent } from "./agent-protocol.ts";

const HIGH_WATER = 512 * 1024;
const LOW_WATER = HIGH_WATER / 2;

function weight(event: AgentEvent): number {
  // Estimate large streaming payloads as UTF-16 and account for each pending event object.
  let chars = 0;
  switch (event.type) {
    case "tool.updated":
      chars = event.outputDelta?.length ?? 0;
      break;
    case "tool.done":
      chars = event.output?.length ?? 0;
      break;
    case "text.delta":
    case "reasoning.delta":
      chars = event.delta.length;
      break;
    case "text.done":
    case "reasoning.done":
      chars = event.text.length;
      break;
  }
  return 512 + 2 * chars;
}

export class AgentEventQueue implements AsyncIterable<AgentEvent> {
  #items: (AgentEvent | undefined)[] = [];
  #head = 0;
  #weight = 0;
  #waiters: ((result: IteratorResult<AgentEvent>) => void)[] = [];
  #paused: { promise: Promise<void>; resolve: () => void } | null = null;
  #ended = false;
  #stopping = false;
  /** Used by classic Node streams; async producers can await drain instead. */
  onPressureChange?: (paused: boolean) => void;

  get ended() {
    return this.#ended;
  }
  get drain(): Promise<void> | undefined {
    return this.#paused?.promise;
  }

  push(event: AgentEvent): void {
    if (this.#ended) return;
    const waiting = this.#waiters.shift();
    if (waiting) {
      waiting({ value: event, done: false });
      return;
    }
    this.#items.push(event);
    this.#weight += weight(event);
    if (!this.#stopping && !this.#paused && this.#weight >= HIGH_WATER) {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      this.#paused = { promise, resolve: release };
      this.onPressureChange?.(true);
    }
  }

  #release(): void {
    if (!this.#paused) return;
    this.#paused.resolve();
    this.#paused = null;
    this.onPressureChange?.(false);
  }

  /** Release paused streams so shutdown can deliver final protocol records and observe process exit. */
  releaseProducer(): void {
    this.#stopping = true;
    this.#release();
  }

  end(): void {
    this.#ended = true;
    this.#release();
    for (const waiting of this.#waiters.splice(0)) waiting({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    return {
      next: async () => {
        const event = this.#items[this.#head];
        if (event !== undefined) {
          this.#items[this.#head++] = undefined;
          this.#weight -= weight(event);
          if (this.#weight <= LOW_WATER) this.#release();
          if (this.#head === this.#items.length || (this.#head >= 256 && this.#head * 2 >= this.#items.length)) {
            this.#items = this.#items.slice(this.#head);
            this.#head = 0;
          }
          return { value: event, done: false };
        }
        if (this.#ended) return { value: undefined, done: true };
        return new Promise((resolve) => this.#waiters.push(resolve));
      },
      return: async () => {
        this.#items = [];
        this.#head = this.#weight = 0;
        this.end();
        return { value: undefined, done: true };
      },
    };
  }
}
