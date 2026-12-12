// Test-only adapter whose sessions are driven by the test: it pushes AgentEvents and inspects calls.
import type {
  AgentAdapter,
  AgentCapabilities,
  AgentEvent,
  AgentSession,
  NativeRef,
  Readiness,
  RequestAnswer,
  StartOptions,
  TurnInput,
} from "@ramulus/core";

export interface ControlledSession extends AgentSession {
  readonly options: StartOptions;
  readonly resumedFrom: NativeRef | null;
  readonly sent: TurnInput[];
  readonly steered: TurnInput[];
  readonly compacts: (string | undefined)[];
  readonly answers: { requestId: string; answer: RequestAnswer }[];
  cancels: number;
  closed: boolean;
  emit(ev: AgentEvent): void;
  /** Ends the event stream as if the process died. */
  crash(): void;
}

export interface ControlledAdapter extends AgentAdapter {
  readonly sessions: ControlledSession[];
  /** Resolves when the n-th session (1-based) has received `count` inputs. */
  waitForSend(n: number, count?: number): Promise<ControlledSession>;
}

export const fullCaps: AgentCapabilities = {
  permissionRequests: true,
  permissionModes: ["read-only", "ask", "auto", "full"],
  questions: true,
  plans: true,
  cancel: true,
  steer: true,
  resume: true,
  fork: false,
  modelCatalog: false,
  compact: true,
};

export function createControlledAdapter(id = "fake", caps: AgentCapabilities = fullCaps): ControlledAdapter {
  const sessions: ControlledSession[] = [];
  const waiters: (() => void)[] = [];
  const notify = () => {
    for (const w of waiters.splice(0)) w();
  };

  const make = (options: StartOptions, resumedFrom: NativeRef | null): ControlledSession => {
    const queue: (AgentEvent | null)[] = [];
    let wake: (() => void) | null = null;
    const ref: NativeRef = resumedFrom ?? { executor: id, nativeId: `native-${sessions.length + 1}` };
    const push = (ev: AgentEvent | null) => {
      queue.push(ev);
      wake?.();
    };
    const s: ControlledSession = {
      executor: id,
      options,
      resumedFrom,
      sent: [],
      steered: [],
      compacts: [],
      answers: [],
      cancels: 0,
      closed: false,
      nativeRef: () => ref,
      async send(input) {
        s.sent.push(input);
        notify();
      },
      ...(caps.steer
        ? {
            async steer(input: TurnInput) {
              s.sent.push(input);
              s.steered.push(input);
              notify();
            },
          }
        : {}),
      ...(caps.compact
        ? {
            async compact(instructions?: string) {
              s.compacts.push(instructions);
              push({
                type: "context.compacted",
                summary: instructions ?? "Compacted",
                tokensBefore: 1000,
                tokensAfter: 200,
              });
            },
          }
        : {}),
      async cancel() {
        s.cancels++;
      },
      async answer(requestId, answer) {
        s.answers.push({ requestId, answer });
      },
      async *events() {
        while (true) {
          if (!queue.length) await new Promise<void>((r) => (wake = r));
          wake = null;
          const ev = queue.shift();
          if (ev === null || ev === undefined) return;
          yield ev;
        }
      },
      async close() {
        s.closed = true;
        push(null);
      },
      emit: (ev) => push(ev),
      crash: () => push(null),
    };
    sessions.push(s);
    notify();
    return s;
  };

  const ready: Readiness = {
    status: "ready",
    version: "1.0.0",
    binary: `/bin/${id}`,
    message: null,
    loginCommand: null,
    models: [],
  };

  return {
    id,
    name: `Fake ${id}`,
    protocol: "test",
    sessions,
    probe: async () => ready,
    capabilities: () => caps,
    start: async (opts) => make(opts, null),
    resume: async (ref, opts) => make(opts, ref),
    waitForSend(n, count = 1) {
      return new Promise((resolve) => {
        const check = () => {
          const s = sessions[n - 1];
          if (s && s.sent.length >= count) resolve(s);
          else waiters.push(check);
        };
        check();
      });
    },
  };
}
