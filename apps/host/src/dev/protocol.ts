// Typed IPC messages exchanged between the Host dev runner and the Host child process.

export type DevParentMessage =
  | { type: "dev.hotSwap"; requestId: number }
  | { type: "dev.queryStatus"; requestId: number }
  | { type: "dev.shutdown" };

export type DevChildMessage =
  | {
      type: "dev.ready";
      pid: number;
      url: string | null;
      instanceId: string;
      hydratedExecutors: boolean;
      startupMs: number;
    }
  | {
      type: "dev.hotSwapped";
      requestId: number;
      ok: boolean;
      generation: number;
      durationMs: number;
      error?: string;
    }
  | {
      type: "dev.status";
      requestId: number;
      activeTurns: number;
      openTerminals: number;
    };
